<script setup>
import { onBeforeUnmount, ref } from 'vue'

const dialog = ref(null)
let previousOverflow = ''
let backdropPressed = false

function open() {
  if (dialog.value.open) return
  previousOverflow = document.documentElement.style.overflow
  dialog.value.showModal()
  document.documentElement.style.overflow = 'hidden'
}

function restoreScroll() {
  document.documentElement.style.overflow = previousOverflow
}

function outside(event) {
  const rect = dialog.value.getBoundingClientRect()
  return event.target === dialog.value
    && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)
}

onBeforeUnmount(() => {
  if (dialog.value?.open) {
    dialog.value.close()
    restoreScroll()
  }
})

defineExpose({ open })
</script>

<template>
  <dialog
    id="tutorial-dialog"
    ref="dialog"
    class="guide"
    aria-labelledby="tutorial-title"
    aria-describedby="tutorial-intro"
    @close="restoreScroll"
    @pointerdown="backdropPressed = outside($event)"
    @click="backdropPressed && outside($event) && dialog.close()"
  >
    <header>
      <div>
        <h2 id="tutorial-title">使用教程</h2>
        <p id="tutorial-intro">从查作业到共享资料，按需阅读下面四个小指南。</p>
      </div>
      <button type="button" aria-label="关闭教程" autofocus @click="dialog.close()">×</button>
    </header>
    <div class="guide-blocks">
      <section aria-labelledby="guide-assignments">
        <h3 id="guide-assignments"><span aria-hidden="true">01</span>作业</h3>
        <ol>
          <li>登录后进入「作业」，各科作业（如果录入也会显示录入的作业）可以看到时间紧急状态显示。</li>
          <li>点作业标题展开要求与附件。「去交作业」会打开这份作业的云邮提交页（第一次没缓存可以来到首页，确定登录后再点一次去交作业就好了）</li>
          <li>班级录入作业按内容说明完成后，点「确认完成」移除，不然会一直存在。</li>
        </ol>
      </section>
      <section aria-labelledby="guide-downloads">
        <h3 id="guide-downloads"><span aria-hidden="true">02</span>文件下载</h3>
        <ol>
          <li>作业附件：展开作业后点附件名。课程资料：进入「课件」，先选课程，再点文件名下载。</li>
          <li>下载完成后可选择下载位置。手机上可到浏览器的下载记录或系统文件应用查找（微信内无法保存时，可用系统浏览器再试）</li>
          <li>失败时先看文件旁的提示，再重新点击下载；学校会话失效时需重新登录。公开仓库与 BYR Docs 的用法见「添加源」。</li>
        </ol>
      </section>
      <section aria-labelledby="guide-classes">
        <h3 id="guide-classes"><span aria-hidden="true">03</span>班级功能</h3>
        <ol>
          <li>登录后进入「班级」，可用名称和加入密码创建班级，也可凭同学提供的班级号与密码加入。</li>
          <li>班内任何成员都能「录入作业」并在作业页可见，不要觉得会有人捣乱，因为会显示录入者学号。</li>
          <li>班级作业请把提交方式写在要求里。创建者可查看、修改加入密码，请只将班级号和密码分享给同学。</li>
        </ol>
      </section>
      <section aria-labelledby="guide-sources">
        <h3 id="guide-sources"><span aria-hidden="true">04</span>添加源</h3>
        <ol>
          <li>公开 GitHub 仓库：粘贴仓库地址，点「添加仓库」，展开仓库后进入文件夹，点文件名下载。</li>
          <li>班级资料源：登录并加入班级后，选择班级，添加公开 GitHub 仓库或网页链接。班级成员可共享查看。</li>
          <li>BYR Docs：输入关键词并选择资料类型搜索。下载需连接认证；学号密码登录会自动尝试连接，企微登录或连接失效时，可在这里补填统一身份认证密码。</li>
        </ol>
      </section>
    </div>
  </dialog>
</template>

<style scoped>
.guide {
  width: min(52rem, calc(100% - 2rem));
  max-height: calc(100dvh - 2rem);
  margin: auto;
  padding: clamp(1rem, 3vw, 1.5rem);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--page);
  overscroll-behavior: contain;
}

.guide::backdrop {
  background: rgb(0 0 0 / 25%);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
}

header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--page);
  box-shadow: 0 -1.5rem 0 var(--page);
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  margin-bottom: 1rem;
}

h2, h3, p, ol { margin: 0; }
h2 { font-size: 1.25rem; }
p { color: var(--muted); font-size: 0.8125rem; }

button {
  flex-shrink: 0;
  width: var(--touch);
  min-height: var(--touch);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  color: var(--ink-soft);
  background: var(--surface);
  font-size: 1.5rem;
  cursor: pointer;
}

button:hover { color: var(--brand-600); border-color: var(--brand-500); }
.guide-blocks { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr)); gap: 0.75rem; }
section { padding: 1rem; border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--surface); }
h3 { margin-bottom: 0.75rem; font-size: 1rem; }
h3 span { margin-right: 0.75rem; color: var(--brand-600); font: 0.75rem var(--font-mono); }
ol { padding-left: 1.25rem; color: var(--ink-soft); font-size: 0.8125rem; line-height: 1.8; }
li + li { margin-top: 0.5rem; }
</style>
