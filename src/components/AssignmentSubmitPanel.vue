<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { auth } from '../composables/auth.js'
import {
  getAssignmentSubmitView,
  submitAssignment,
  uploadAssignmentFile,
} from '../api/assignment-submission.js'

const props = defineProps({
  assignment: { type: Object, required: true },
  uploadUserId: { type: String, default: '' },
  ready: { type: Boolean, default: false },
})

const emit = defineEmits(['submitted'])

// 与部署文档中的 nginx / Cloudflare 上传上限保持一致。
const MAX_FILE_BYTES = 100 * 1024 * 1024

const sessionId = computed(() => auth.sessionIdFor('ucloud'))
const content = ref('')
const files = ref([])
const fileInput = ref(null)
const loadingStatus = ref(true)
const statusKnown = ref(false)
const submitted = ref(false)
const confirming = ref(false)
const submitting = ref(false)
const uploadingFiles = ref(false)
const submissionSent = ref(false)
const uncertain = ref(false)
const error = ref('')
const progress = ref(null)
const uploadController = ref(null)
const uploadedIds = new Map()

const assignmentId = computed(() => String(props.assignment?.id || ''))
const hasPayload = computed(() => Boolean(content.value.trim() || files.value.length))
const canSubmit = computed(() => statusKnown.value
  && !submitted.value
  && !uncertain.value
  && !submitting.value
  && !loadingStatus.value
  && hasPayload.value
  && (!files.value.length || Boolean(props.uploadUserId)))

function isSubmittedRecord(value) {
  const record = value?.data ?? value
  if (!record || typeof record !== 'object') return false
  const status = Number(record.assignmentStatus)
  if (status === 99) return false
  if (status === 0 || status === 1) return true
  return Boolean(record.submitTime || record.submitAt || record.submissionTime || record.submissionId)
}

function fileKey(file) {
  return [assignmentId.value, file.name, file.size, file.lastModified].join('|')
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function markConfirmed() {
  submitted.value = true
  statusKnown.value = true
  uncertain.value = false
  confirming.value = false
  error.value = ''
  content.value = ''
  files.value = []
  uploadedIds.clear()
  if (fileInput.value) fileInput.value.value = ''
  emit('submitted', assignmentId.value)
}

async function readSchoolStatus(signal) {
  const view = await getAssignmentSubmitView(sessionId.value, assignmentId.value, { signal })
  return { submitted: isSubmittedRecord(view), view }
}

async function refreshStatus() {
  if (!props.ready || !sessionId.value || !assignmentId.value) {
    loadingStatus.value = false
    error.value = '请先登录云邮，再核对学校提交状态。'
    return null
  }

  loadingStatus.value = true
  error.value = ''
  try {
    const result = await readSchoolStatus()
    statusKnown.value = true
    submitted.value = result.submitted
    if (result.submitted) markConfirmed()
    return result.submitted
  } catch (caught) {
    statusKnown.value = false
    error.value = caught?.message || '暂时无法读取学校提交记录。'
    return null
  } finally {
    loadingStatus.value = false
  }
}

async function confirmSubmission(signal) {
  for (const delayMs of [0, 1500, 4000]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
    try {
      const result = await readSchoolStatus(signal)
      if (result.submitted) {
        submitted.value = true
        markConfirmed()
        return true
      }
    } catch {
      // 上游可能正在落库；继续短暂轮询，最后让用户手动核对，不自动重交。
    }
  }
  return false
}

function addFiles(event) {
  if (submitting.value) return
  const incoming = [...(event.target.files || [])]
  const existing = new Set(files.value.map(fileKey))
  const accepted = []
  const tooLarge = []
  for (const file of incoming) {
    if (existing.has(fileKey(file))) continue
    if (file.size > MAX_FILE_BYTES) tooLarge.push(file.name)
    else accepted.push(file)
  }
  files.value = [...files.value, ...accepted]
  if (tooLarge.length) {
    error.value = `单个附件不能超过 ${formatSize(MAX_FILE_BYTES)}：${tooLarge.join('、')}`
  } else if (error.value.startsWith('单个附件不能超过')) {
    error.value = ''
  }
  event.target.value = ''
}

function removeFile(file) {
  files.value = files.value.filter((item) => fileKey(item) !== fileKey(file))
}

function requestSubmit() {
  error.value = ''
  if (!canSubmit.value) return
  confirming.value = true
}

async function runSubmit() {
  if (!canSubmit.value || !confirming.value) return
  confirming.value = false
  submitting.value = true
  submissionSent.value = false
  error.value = ''
  progress.value = null
  // 确认时快照载荷：上传可能持续很久，期间输入的变化不应进入这次提交。
  const filesToSend = [...files.value]
  const contentToSend = content.value
  const controller = new AbortController()
  uploadController.value = controller

  try {
    const attachmentIds = []
    for (const [index, file] of filesToSend.entries()) {
      const key = fileKey(file)
      let attachmentId = uploadedIds.get(key)
      if (!attachmentId) {
        uploadingFiles.value = true
        progress.value = { index: index + 1, count: filesToSend.length, name: file.name, loaded: 0, total: file.size, sent: false }
        try {
          attachmentId = await uploadAssignmentFile(sessionId.value, {
            file,
            userId: props.uploadUserId,
            signal: controller.signal,
            onProgress: (event) => {
              progress.value = { index: index + 1, count: filesToSend.length, name: file.name, ...event }
            },
          })
        } finally {
          uploadingFiles.value = false
        }
        uploadedIds.set(key, attachmentId)
      }
      attachmentIds.push(attachmentId)
    }

    submissionSent.value = true
    await submitAssignment(sessionId.value, {
      assignmentId: assignmentId.value,
      content: contentToSend,
      attachmentIds,
      signal: controller.signal,
    })

    const confirmed = await confirmSubmission(controller.signal)
    if (!confirmed) {
      uncertain.value = true
      error.value = '提交请求已发送，但学校暂未确认记录。请先核对状态，不要直接重复提交。'
    }
  } catch (caught) {
    const status = Number(caught?.status)
    if (status === 409) {
      if (caught?.code === 'SUBMISSION_IN_PROGRESS') {
        // 另一份提交正在处理：显示“处理中，请稍后核对”，不能当成已提交也不要自动重发。
        error.value = caught?.message || '这份作业正在提交处理中，请稍后核对学校记录，不要重复提交。'
        return
      }
      // 后端确认学校已有记录（ASSIGNMENT_ALREADY_SUBMITTED 或旧语义）：
      // 刷新成“已提交”，不要误导用户重试。
      const alreadySubmitted = await refreshStatus()
      if (alreadySubmitted !== true && !error.value) {
        error.value = caught?.message || '学校已记录这份作业的提交，请先核对作业状态。'
      }
      return
    }
    if (status >= 400 && status < 500) {
      // 后端在学校之前就拒绝了（如会话过期、参数错误），结果明确，不能报“未知”。
      error.value = caught?.message || '提交失败，请检查登录状态后重试。'
      return
    }
    if (submissionSent.value) {
      const confirmed = await confirmSubmission(controller.signal)
      if (confirmed) return
      uncertain.value = true
      error.value = '提交结果暂时无法确认。请先核对学校状态，不要直接重复提交。'
    } else if (caught?.name === 'AbortError') {
      error.value = '附件上传已取消；已上传的附件会在本页面重试时复用。'
    } else {
      error.value = caught?.message || '提交失败，请稍后重试或使用官方提交页。'
    }
  } finally {
    submitting.value = false
    submissionSent.value = false
    uploadController.value = null
    progress.value = null
  }
}

async function verifyUncertainSubmission() {
  uncertain.value = false
  const result = await refreshStatus()
  if (result === false) {
    error.value = '学校当前仍显示未提交。若刚才的请求仍在处理中，请稍候再核对；确认未提交后才可重试。'
  } else if (result === null) {
    uncertain.value = true
  }
}

function cancelUpload() {
  uploadController.value?.abort()
}

onMounted(() => refreshStatus())
watch([sessionId, assignmentId], () => refreshStatus())
onUnmounted(() => uploadController.value?.abort())
</script>

<template>
  <section class="experimental-submit" aria-label="本站实验性提交">
    <header class="submit-heading">
      <h4>本站提交（实验）</h4>
      <span class="experimental-badge">实验功能</span>
    </header>

    <p class="submit-warning">
      提交内容和附件会直接上传到学校云邮。提交后本站不能撤回；提交结果以学校记录为准。
    </p>

    <p v-if="loadingStatus" class="submit-status" role="status">正在核对学校提交记录…</p>
    <div v-else-if="submitted" class="submit-success" role="status">
      学校已记录这份作业的提交。若要检查附件或批阅情况，可继续使用上方官方提交页。
    </div>

    <template v-else>
      <p v-if="!statusKnown" class="submit-hint" role="alert">
        {{ error }}
        <button class="submit-secondary" type="button" @click="refreshStatus">重新核对</button>
      </p>

      <template v-else-if="!uncertain">
        <label class="submit-field">
          <span>提交正文（可选）</span>
          <textarea v-model="content" rows="4" :disabled="submitting" aria-label="提交正文" placeholder="填写给老师的提交内容" />
        </label>

        <label class="submit-picker">
          <input ref="fileInput" type="file" multiple :disabled="submitting" @change="addFiles">
          <span>添加附件</span>
          <small>文件会逐个上传，上传期间可取消；单个文件不超过 {{ formatSize(MAX_FILE_BYTES) }}。</small>
        </label>

        <ul v-if="files.length" class="submit-files" aria-label="待上传附件">
          <li v-for="file in files" :key="fileKey(file)">
            <span>{{ file.name }} · {{ formatSize(file.size) }}</span>
            <button type="button" :disabled="submitting" :aria-label="`移除 ${file.name}`" @click="removeFile(file)">移除</button>
          </li>
        </ul>

        <p v-if="files.length && !uploadUserId" class="submit-error" role="alert">
          缺少云邮用户信息，无法上传附件；请重新登录或打开官方提交页。
        </p>

        <div v-if="progress" class="submit-progress" role="status" aria-live="polite">
          <progress v-if="progress.total" :value="progress.loaded" :max="progress.total" />
          <span>
            {{ progress.sent ? '文件已发出，等待学校处理…' : `正在上传附件 ${progress.index}/${progress.count}「${progress.name}」` }}
          </span>
        </div>

        <p v-if="error" class="submit-error" role="alert">{{ error }}</p>

        <div v-if="confirming" class="submit-confirm" role="group" aria-label="确认提交作业">
          <p>确认将「{{ assignment.title }}」提交到学校？提交后无法通过本站撤回。</p>
          <button type="button" :disabled="submitting" @click="runSubmit">确认提交到学校</button>
          <button class="submit-secondary" type="button" :disabled="submitting" @click="confirming = false">返回修改</button>
        </div>
        <div v-else class="submit-actions">
          <button type="button" :disabled="!canSubmit" @click="requestSubmit">{{ submitting ? '处理中…' : '提交到学校' }}</button>
          <button v-if="uploadingFiles" class="submit-secondary" type="button" @click="cancelUpload">取消上传</button>
          <span v-if="!hasPayload" class="submit-hint">填写正文或添加附件后才能提交。</span>
        </div>
      </template>

      <div v-else class="submit-uncertain" role="alert">
        <p>{{ error }}</p>
        <button type="button" @click="verifyUncertainSubmission">核对学校状态</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.experimental-submit {
  display: grid;
  gap: 0.7rem;
  margin-top: 0.9rem;
  padding: 0.9rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface-sunken);
  color: var(--ink);
}

.submit-heading,
.submit-actions,
.submit-confirm,
.submit-uncertain,
.submit-files li,
.submit-picker {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.55rem;
}

.submit-heading {
  justify-content: space-between;
}

.submit-heading h4,
.submit-warning,
.submit-confirm p,
.submit-uncertain p {
  margin: 0;
}

.experimental-badge {
  padding: 0.15rem 0.45rem;
  border-radius: var(--radius-pill);
  color: var(--warn);
  background: var(--warn-bg);
  font-size: 0.72rem;
}

.submit-warning,
.submit-hint,
.submit-picker small,
.submit-progress,
.submit-status,
.submit-success,
.submit-error {
  font-size: 0.8rem;
  line-height: 1.55;
}

.submit-warning,
.submit-uncertain {
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--warn-line);
  border-radius: var(--radius-sm);
  color: var(--warn);
  background: var(--warn-bg);
}

.submit-field {
  display: grid;
  gap: 0.35rem;
  font-size: 0.82rem;
  font-weight: 600;
}

.submit-field textarea {
  width: 100%;
  min-height: 5rem;
  padding: 0.65rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-weight: 400;
  resize: vertical;
}

.submit-picker {
  width: fit-content;
  cursor: pointer;
}

.submit-picker input {
  width: 1px;
  height: 1px;
  opacity: 0;
  position: absolute;
}

.submit-picker input:focus-visible + span {
  outline: 2px solid var(--brand-500);
  outline-offset: 2px;
}

.submit-picker span,
.submit-actions button,
.submit-confirm button,
.submit-uncertain button,
.submit-secondary {
  min-height: var(--touch);
  padding: 0.35rem 0.75rem;
  border: 1px solid var(--brand-500);
  border-radius: var(--radius-sm);
  color: var(--brand-700);
  background: var(--surface);
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}

.submit-picker small {
  color: var(--muted);
}

.submit-files {
  display: grid;
  gap: 0.35rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.submit-files li {
  justify-content: space-between;
  min-width: 0;
  font-size: 0.8rem;
}

.submit-files li span {
  overflow-wrap: anywhere;
}

.submit-files button {
  flex-shrink: 0;
  border: 0;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
}

.submit-progress {
  display: grid;
  gap: 0.35rem;
}

.submit-progress progress {
  width: 100%;
  height: 0.55rem;
  accent-color: var(--brand-600);
}

.submit-hint {
  margin: 0;
  color: var(--muted);
}

.submit-error {
  margin: 0;
  color: var(--error);
}

.submit-success {
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--ok-line);
  border-radius: var(--radius-sm);
  color: var(--ok);
  background: var(--ok-bg);
}

.submit-actions button:disabled,
.submit-confirm button:disabled,
.submit-files button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

@media (max-width: 28rem) {
  .experimental-submit { padding: 0.7rem; }
  .submit-picker { align-items: flex-start; }
}
</style>
