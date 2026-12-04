<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { auth } from '../composables/auth.js'
import { timetable } from '../composables/timetable.js'
import { currentTimetableWeek, groupTimetableCourses } from '../utils/timetable-cache.js'
import { hainanPeriodTime, periodRange } from '../utils/period-times.js'
import { formatUpdatedAt, beijingDateString } from '../utils/format.js'

const props = defineProps({
  /** 教务处登录态是否就绪。 */
  ready: { type: Boolean, default: false },
  /** 已登录但教务侧不可用（降级登录/企微登录）：显示黄条说明而非未登录空态。 */
  degraded: { type: Boolean, default: false },
})

const gridScroll = ref(null)
/** 首次渲染后只自动定位一次「今天」列，用户手动切周/滚动后不再干预。 */
let revealedToday = false

// ── 节次时刻显示模式：双显（默认）/ 仅北京 / 仅海南 ──────────────────────────
// 设备级偏好（不分账号），记住上次选择。
const TIME_MODE_KEY = 'bupt-week-time-mode-v1'
const TIME_MODES = ['both', 'bj', 'hn']
const timeMode = ref(readTimeMode())

function readTimeMode() {
  try {
    const saved = localStorage.getItem(TIME_MODE_KEY)
    return TIME_MODES.includes(saved) ? saved : 'both'
  } catch {
    return 'both'
  }
}

function setTimeMode(mode) {
  timeMode.value = mode
  try {
    localStorage.setItem(TIME_MODE_KEY, mode)
  } catch {
    /* 隐私模式等存不进就算了，本次会话内仍生效 */
  }
}

// ── 教务密码补填（降级登录的出路之一） ─────────────────────────────────────
const passwordFormOpen = ref(false)
const passwordInput = ref('')
const passwordBusy = ref(false)
const passwordError = ref('')

async function submitJwglPassword() {
  if (!passwordInput.value || passwordBusy.value) return
  passwordBusy.value = true
  passwordError.value = ''
  try {
    await auth.submitJwglPassword(passwordInput.value)
    // 成功：jwglReady 变 true，黄条（含本表单）整块卸载，下方开始自动同步
    passwordInput.value = ''
  } catch (caught) {
    passwordError.value = caught.message || '补填失败，请稍后重试'
  } finally {
    passwordBusy.value = false
  }
}

/** 降级黄条文案按登录路径说话：企微识别只建云邮会话（教务不支持免密），
 *  密码登录降级才是「密码不同/教务不可用」。两条路的出路同为补填教务密码。 */
const degradedNotice = computed(() => auth.viaWecom.value
  ? '企业微信识别只建立了云邮（作业）会话。课表需要教务会话，而教务系统不支持免密识别——'
    + '补填一次教务密码即可（通常与统一身份密码相同）。作业功能不受影响。'
  : '本次登录没有建立教务会话：可能是教务系统密码与统一身份密码不同，'
    + '也可能是教务系统暂时不可用。作业功能不受影响。')

const periods = computed(() => timetable.activeWeek.value?.periods ?? [])
const days = computed(() => timetable.activeWeek.value?.days ?? [])
const weeks = computed(() => timetable.weeks.value)
const currentWeek = computed(() => timetable.currentWeek.value)

/** 本周（按日期推算）周号，用于下拉框标注。 */
const thisWeekNumber = computed(() => (weeks.value.length ? currentTimetableWeek(weeks.value) : null))

/** 每天的课程分组（重叠课程同组并列），供网格单元格渲染。 */
const dayGroups = computed(() => {
  const courses = timetable.activeWeek.value?.courses ?? []
  return days.value.map((_, index) => groupTimetableCourses(courses, index + 1))
})

/** 每天的单元格布局。groupTimetableCourses 保证组与组互不重叠，所以每组
 *  直接用 rowspan 铺满 start..end 的所有行；被跨过的行不渲染该格。
 *  Map: 节次号 → { group }（组在此行开始）| { covered: true }（被上方跨行格占据）。 */
const dayLayouts = computed(() =>
  dayGroups.value.map((groups) => {
    const layout = new Map()
    for (const group of groups) {
      layout.set(group.start, { group })
      for (let period = group.start + 1; period <= group.end; period += 1) {
        layout.set(period, { covered: true })
      }
    }
    return layout
  }),
)

/** 'empty' 空格渲染 td；'start' 组首行渲染带 rowspan 的 td；'covered' 被
 *  上方跨行格占据，本行不渲染该格（渲染了表格会多出一列）。 */
function cellState(dayIndex, periodNumber) {
  const cell = dayLayouts.value[dayIndex]?.get(periodNumber)
  if (!cell) return 'empty'
  return cell.group ? 'start' : 'covered'
}

function groupAt(dayIndex, periodNumber) {
  return dayLayouts.value[dayIndex]?.get(periodNumber)?.group ?? null
}

/** 课程名 → 稳定色号（0-7）：同名课程永远同色，跨周、跨单元格一致。
 *  简单字符和哈希足够——只为视觉区分，无安全诉求。 */
const PALETTE_SIZE = 8
function courseColor(name) {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) % 997
  }
  return `c${hash % PALETTE_SIZE}`
}

/** 悬停气泡：课名节次 + 两校区具体起止时刻 + 地点。两套时间都给——
 *  气泡是对照用的，不随显示模式切换。 */
function courseTooltip(course) {
  const { bj, hn } = periodRange(course.start, course.end)
  const lines = [`${course.name} ${course.schedule}`]
  if (bj) lines.push(`北京 ${bj}`)
  if (hn) lines.push(`海南 ${hn}`)
  if (course.location) lines.push(course.location)
  return lines.join('\n')
}

const syncBanner = computed(() => {
  if (timetable.syncState.value === 'syncing') {
    const { done, total } = timetable.syncProgress.value
    return `正在同步课表（${done}/${total} 周）…`
  }
  return ''
})

/** 「更新于 X」：让用户知道手里的数据是多久前的（可看懂原则）。 */
const savedAtText = computed(() => formatUpdatedAt(timetable.savedAt.value))

/** 课表日期是教务给的北京时间墙上钟，今天也按北京日期比
 *  （设备在海外时区时，本地日期会和北京差一天）。 */
function isToday(dayIndex) {
  const day = timetable.activeWeek.value?.days?.[dayIndex]
  return day?.date === beijingDateString(0)
}

const weekIndex = computed(() => weeks.value.findIndex((week) => week.week === currentWeek.value))
const canPrev = computed(() => weekIndex.value > 0)
const canNext = computed(() => weekIndex.value !== -1 && weekIndex.value < weeks.value.length - 1)

function shiftWeek(delta) {
  const target = weeks.value[weekIndex.value + delta]
  if (target) timetable.selectWeek(target.week)
}

/** 网格横向超宽时，把「今天」列滚进视口并大致居中——
 *  否则手机首屏只能看到周一到周三，今天在第几列完全不可知。
 *  数据就绪有两条路径：异步 sync 后 activeWeek 变化（watch 兜住），
 *  以及组件重挂载时缓存已就绪、activeWeek 不再变化（onMounted 兜住）。 */
async function revealTodayColumn() {
  if (revealedToday) return
  const scroller = gridScroll.value
  if (!scroller) return
  const todayTh = scroller.querySelector('thead th.today')
  if (!todayTh) return
  revealedToday = true
  await nextTick()
  const target = todayTh.offsetLeft - (scroller.clientWidth - todayTh.offsetWidth) / 2
  scroller.scrollTo({ left: Math.max(0, target) })
}

watch(() => timetable.activeWeek.value, () => {
  nextTick(revealTodayColumn)
})

onMounted(() => {
  nextTick(revealTodayColumn)
})

function startSync() {
  if (props.ready && timetable.syncState.value === 'idle') {
    timetable.sync()
  }
}

onMounted(startSync)
watch(() => props.ready, startSync)
</script>

<template>
  <section class="pane">
    <header class="pane-head">
      <h2>课表</h2>
      <div v-if="weeks.length" class="week-nav">
        <button class="week-step" type="button" :disabled="!canPrev" aria-label="上一周" @click="shiftWeek(-1)">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M10.5 3 5.5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <label class="week-picker">
          <span class="visually-hidden">选择周次</span>
          <select :value="currentWeek" @change="timetable.selectWeek(Number($event.target.value))">
            <option v-for="week in weeks" :key="week.week" :value="week.week">
              第 {{ week.week }} 周{{ week.week === thisWeekNumber ? '（本周）' : '' }}
            </option>
          </select>
        </label>
        <button class="week-step" type="button" :disabled="!canNext" aria-label="下一周" @click="shiftWeek(1)">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M5.5 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </div>

      <!-- 校区时刻切换：双显/北京/海南，双显为默认 -->
      <div class="time-mode" role="group" aria-label="节次时刻校区">
        <button
          v-for="mode in [{ key: 'bj', label: '北京' }, { key: 'both', label: '双显' }, { key: 'hn', label: '海南' }]"
          :key="mode.key"
          type="button"
          :class="{ active: timeMode === mode.key }"
          :aria-pressed="timeMode === mode.key"
          @click="setTimeMode(mode.key)"
        >{{ mode.label }}</button>
      </div>
    </header>

    <!-- 同步中：转圈 + 进度，让等待有反馈 -->
    <p v-if="syncBanner" class="notice notice-sync" role="status">
      <svg class="spin" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="28" stroke-dashoffset="22" stroke-linecap="round" />
      </svg>
      {{ syncBanner }}
    </p>

    <!-- 部分同步：说清现状（哪些能用）、原因猜测、给出路（补齐按钮） -->
    <div v-else-if="timetable.syncState.value === 'partial'" class="notice notice-warn" role="status">
      <span class="notice-text">
        已同步 {{ weeks.length }}/{{ weeks.length + timetable.pendingWeeks.value }} 周，还有
        {{ timetable.pendingWeeks.value }} 周暂时拿不到（通常是校园网不稳定），已同步的周次照常可用。
        <span v-if="savedAtText">数据更新于 {{ savedAtText }}。</span>
      </span>
      <button class="notice-action" type="button" @click="timetable.retry()">补齐缺失周次</button>
    </div>

    <!-- 一周都没拿到：说人话 + 重试出路，不留死胡同 -->
    <div v-else-if="timetable.error.value && !weeks.length" class="notice notice-error" role="alert">
      <span class="notice-text">课表同步失败：{{ timetable.error.value }}</span>
      <button class="notice-action" type="button" @click="timetable.retry()">重试</button>
    </div>

    <!-- 已登录但教务侧不可用（降级登录/企微登录）：黄条按登录路径说明 + 补填出路 -->
    <div v-if="!ready && degraded" class="notice notice-warn" role="status">
      <span class="notice-text">{{ degradedNotice }}</span>
      <button class="notice-action" type="button" @click="passwordFormOpen = !passwordFormOpen">
        {{ passwordFormOpen ? '收起' : '补填教务密码' }}
      </button>
      <form v-if="passwordFormOpen" class="password-form" @submit.prevent="submitJwglPassword">
        <input
          v-model="passwordInput"
          type="password"
          placeholder="教务系统密码"
          autocomplete="current-password"
          :disabled="passwordBusy"
          required
        />
        <button class="notice-action" type="submit" :disabled="passwordBusy || !passwordInput">
          {{ passwordBusy ? '验证中…' : '验证并获取课表' }}
        </button>
      </form>
      <p v-if="passwordError" class="password-error">{{ passwordError }}</p>
    </div>
    <p v-else-if="!ready" class="empty">
      登录后可以查看课表。未登录也能浏览此页面，只是没有数据。
    </p>
    <p v-else-if="!weeks.length" class="empty">
      正在获取课表…
    </p>

    <div v-else ref="gridScroll" class="grid-scroll">
      <table class="grid">
        <thead>
          <tr>
            <th class="corner">节次</th>
            <th v-for="(day, index) in days" :key="day.label" :class="{ today: isToday(index) }">
              {{ day.label }}
              <span v-if="isToday(index)" class="today-tag">今天</span>
              <span v-if="day.date" class="day-date">{{ day.date.slice(5) }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="period in periods" :key="period.number">
            <th class="period">
              <span class="period-number">{{ period.number }}</span>
              <span v-if="timeMode !== 'hn'" class="period-time">京 {{ period.time }}</span>
              <span v-if="timeMode !== 'bj' && hainanPeriodTime(period.number)" class="period-time period-time-hn">
                琼 {{ hainanPeriodTime(period.number) }}
              </span>
            </th>
            <template v-for="(_, dayIndex) in dayGroups" :key="dayIndex">
              <!-- covered 的格不渲染：上方 rowspan 格已经占了这一列的这一行 -->
              <td
                v-if="cellState(dayIndex, period.number) !== 'covered'"
                class="cell"
                :class="{ 'cell-today': isToday(dayIndex), 'cell-course': cellState(dayIndex, period.number) === 'start' }"
                :rowspan="cellState(dayIndex, period.number) === 'start'
                  ? groupAt(dayIndex, period.number).end - period.number + 1
                  : undefined"
              >
                <span
                  v-for="course in groupAt(dayIndex, period.number)?.courses ?? []"
                  :key="`${course.name}|${course.start}|${course.end}`"
                  class="course-item"
                  :class="courseColor(course.name)"
                  :title="courseTooltip(course)"
                >
                  <strong class="course-name">{{ course.name }}</strong>
                  <span class="course-meta">{{ course.location }}</span>
                </span>
              </td>
            </template>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="note">
      课表来自教务处系统，与作业共用同一套统一身份认证，登录一次即可。
      数据按周缓存在本设备，切换周次不需要联网。
      节次时刻可按校区切换（双显/北京/海南）：琼 = 海南校区作息，上午与北京相同、下午起略晚。悬停课程卡可见具体起止时间。
      <span v-if="savedAtText">上次同步：{{ savedAtText }}。</span>
    </p>
  </section>
</template>

<style scoped>
.pane {
  display: grid;
  gap: 0.75rem;
}

.pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
}

/* 校区时刻切换：与周切换器同一套语言，激活项品牌色胶囊 */
.time-mode {
  display: flex;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  overflow: hidden;
}

.time-mode button {
  min-height: var(--touch);
  padding: 0 0.7rem;
  border: none;
  background: none;
  color: var(--ink-soft);
  font: inherit;
  font-size: 0.8125rem;
  cursor: pointer;
}

.time-mode button + button {
  border-left: 1px solid var(--line);
}

.time-mode button.active {
  color: var(--button-ink);
  font-weight: 500;
  background: var(--button-bg);
}

h2 {
  margin: 0;
  font-size: 1.25rem;
}

/* 周切换器：箭头与下拉拼成一组，视觉上是一个控件 */
.week-nav {
  display: flex;
  align-items: stretch;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  overflow: hidden;
}

.week-step {
  display: grid;
  place-items: center;
  width: var(--touch);
  min-height: var(--touch);
  padding: 0;
  border: none;
  border-radius: 0;
  background: none;
  color: var(--ink-soft);
  cursor: pointer;
  transition: background 0.15s ease;
}

.week-step + .week-picker {
  border-left: 1px solid var(--line);
  border-right: 1px solid var(--line);
}

.week-step:active:not(:disabled) {
  background: var(--surface-sunken);
}

.week-step:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.week-picker select {
  min-height: var(--touch);
  padding: 0 0.5rem;
  border: none;
  /* 只继承字体族，字号走全局 select 16px 规则（防聚焦缩放） */
  font-family: inherit;
  font-size: 16px;
  color: var(--ink);
  background: transparent;
  cursor: pointer;
}

.notice {
  margin: 0;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-sm);
  font-size: 0.8125rem;
  color: var(--muted);
  background: var(--surface-sunken);
  border: 1px solid var(--line);
}

/* 三种状态提示：进行中（中性）、部分成功（黄）、彻底失败（红）。
   都允许放一个 ≥44px 的行动按钮，错误永远给出路。 */
.notice-sync {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.spin {
  flex-shrink: 0;
  animation: rotate 0.8s linear infinite;
}

@keyframes rotate {
  to {
    transform: rotate(360deg);
  }
}

.notice-warn {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  color: var(--warn);
  background: var(--warn-bg);
  border-color: var(--warn-line);
}

.notice-warn .notice-text {
  color: var(--warn);
  line-height: 1.55;
}

/* 补填教务密码的就地表单：与登录面板同一套输入规范（16px 防 iOS 缩放） */
.password-form {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
}

.password-form input {
  flex: 1 1 12rem;
  min-height: var(--touch);
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--warn-line);
  border-radius: var(--radius-sm);
  font-family: inherit;
  font-size: 16px;
  color: var(--ink);
  background: var(--surface);
}

.password-error {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--error);
}

.notice-error {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  color: var(--error);
  background: var(--error-bg);
  border-color: var(--error-line);
}

.notice-error .notice-text {
  color: var(--error);
  line-height: 1.55;
}

.notice-action {
  align-self: flex-start;
  min-height: var(--touch);
  padding: 0.4rem 1rem;
  border: 1px solid currentColor;
  border-radius: var(--radius-pill);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.8125rem;
  font-weight: 500;
  cursor: pointer;
}

.empty {
  margin: 0;
  padding: 2rem 1rem;
  border: 1px dashed var(--line);
  border-radius: var(--radius-md);
  color: var(--muted);
  font-size: 0.875rem;
  line-height: 1.6;
  text-align: center;
  background: var(--surface);
}

.grid-scroll {
  position: relative;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}

/* 右缘渐隐：提示还有列可横向滑动（手机上不易发现可滚）。
   只在窄屏启用——那里 min-width 40rem 的网格必然超宽。 */
.grid-scroll::after {
  content: '';
  position: absolute;
  top: 1px;
  right: 1px;
  bottom: 1px;
  width: 2rem;
  pointer-events: none;
  background: linear-gradient(90deg, transparent, var(--surface));
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  display: none;
}

@media (max-width: 43rem) {
  .grid-scroll::after {
    display: block;
  }
}

.grid {
  border-collapse: collapse;
  width: 100%;
  min-width: 40rem;
  font-size: 0.75rem;
}

.grid th,
.grid td {
  border: 1px solid var(--line-soft);
  padding: 0.25rem;
  text-align: left;
  vertical-align: top;
}

.grid thead th {
  background: var(--surface);
  font-weight: 500;
  text-align: center;
  padding: 0.5rem 0.25rem;
  position: sticky;
  top: 0;
  z-index: 1;
}

/* 今日列：表头品牌色胶囊 + 「今天」角标，列身淡染贯穿 */
.grid thead .today {
  color: var(--button-ink);
  font-weight: 600;
  background: var(--button-bg);
  border-radius: var(--radius-sm);
}

.today-tag {
  display: block;
  margin-top: 0.1rem;
  font-size: 0.625rem;
  font-weight: 500;
  color: var(--button-ink);
  background: color-mix(in srgb, var(--button-ink) 12%, transparent);
  border-radius: var(--radius-pill);
  padding: 0 0.35rem;
}

.grid thead .today .day-date {
  color: var(--button-ink);
}

.cell-today {
  background: var(--brand-050);
  background: color-mix(in srgb, var(--brand-500) 9%, transparent);
}

.day-date {
  display: block;
  color: var(--muted);
  font-weight: 400;
  font-size: 0.6875rem;
}

/* 节次列横向 sticky：滚动看后半周时仍知道当前是第几节。
   要铺实底色，否则课程块会从底下透出来。 */
.corner,
.period {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--surface);
  box-shadow: inset -1px 0 0 var(--line-soft);
}

.corner {
  width: 4.6rem;
}

.period {
  text-align: center;
  font-weight: 400;
}

.period-number {
  display: block;
  font-weight: 500;
}

.period-time {
  display: block;
  color: var(--muted);
  font-size: 0.625rem;
  white-space: nowrap;
}

.period-time {
  display: block;
  color: var(--muted);
  font-size: 0.625rem;
  white-space: nowrap;
}

/* 海南时刻比北京弱一档：主时间线是教务的北京时刻，琼行只是对照 */
.period-time-hn {
  opacity: 0.75;
}

.cell {
  height: 3.25rem;
}

/* 跨节课程格：rowspan 铺满 start..end 后，唯一的课程卡撑满整格高度，
   视觉上「这节课占满全部时间」；并列多卡时保持自然高度不硬撑。 */
.cell-course .course-item:only-child {
  height: 100%;
  box-sizing: border-box;
}

/* 课程卡：同名课程固定一色（courseColor 哈希分配），左缘用同系强色 */
.course-item {
  display: grid;
  gap: 0.125rem;
  padding: 0.3rem 0.35rem 0.3rem 0.45rem;
  border-radius: 0.375rem;
  border: 1px solid;
  border-left: 3px solid var(--c-strong);
  line-height: 1.4;
}

.course-item + .course-item {
  margin-top: 0.25rem;
}

.course-name {
  font-size: 0.75rem;
}

.course-meta {
  color: var(--muted);
}

.note {
  margin: 0;
  color: var(--muted);
  font-size: 0.75rem;
  line-height: 1.6;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

/* 8 色课程色板：柔和底色 + 同系边框/文字 + 左缘强色。
   去掉了灰白系——它看起来像未渲染/禁用态。 */
.c0 { --c-strong: #758fa8; background: #edf0f3; border-color: #cad5df; color: #3e536b; }
.c1 { --c-strong: #6c9587; background: #eaf0ec; border-color: #c7d8cd; color: #3f6456; }
.c2 { --c-strong: #8b9c68; background: #eef0e6; border-color: #d1d8bd; color: #586a3e; }
.c3 { --c-strong: #b59a57; background: #f5f0df; border-color: #e1d5b4; color: #806126; }
.c4 { --c-strong: #b98862; background: #f7ede2; border-color: #e6cfb8; color: #825a36; }
.c5 { --c-strong: #ae7b78; background: #f3e9e6; border-color: #dfc9c3; color: #825653; }
.c6 { --c-strong: #9787ab; background: #eeebf1; border-color: #d5ccdf; color: #6d587e; }
.c7 { --c-strong: #779aa2; background: #eaf0f1; border-color: #c7d8db; color: #476d75; }

/* 跟随手动主题，不能只依据系统的 prefers-color-scheme。 */
:global([data-theme='dark'] .course-item.c0) { --c-strong: #60a5fa; background: #17233a; border-color: #2b4468; color: #bfdbfe; }
:global([data-theme='dark'] .course-item.c1) { --c-strong: #2dd4bf; background: #102e2b; border-color: #1f5049; color: #99f6e4; }
:global([data-theme='dark'] .course-item.c2) { --c-strong: #4ade80; background: #132718; border-color: #275233; color: #bbf7d0; }
:global([data-theme='dark'] .course-item.c3) { --c-strong: #facc15; background: #2b2410; border-color: #55461a; color: #fde68a; }
:global([data-theme='dark'] .course-item.c4) { --c-strong: #fb923c; background: #2b1c0e; border-color: #5c3a1a; color: #fed7aa; }
:global([data-theme='dark'] .course-item.c5) { --c-strong: #fb7185; background: #2b1216; border-color: #5c2430; color: #fecdd3; }
:global([data-theme='dark'] .course-item.c6) { --c-strong: #a78bfa; background: #221a38; border-color: #43356b; color: #ddd6fe; }
:global([data-theme='dark'] .course-item.c7) { --c-strong: #22d3ee; background: #102a33; border-color: #1e4a57; color: #a5f3fc; }
</style>
