import { readonly, ref } from 'vue'

const STORAGE_KEY = 'bupt-week-experimental-assignment-submit-v1'

function readEnabled() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

const assignmentSubmissionEnabled = ref(readEnabled())

function setAssignmentSubmissionEnabled(enabled) {
  assignmentSubmissionEnabled.value = Boolean(enabled)
  try {
    if (assignmentSubmissionEnabled.value) localStorage.setItem(STORAGE_KEY, '1')
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 存储不可用时只影响刷新后的偏好，本次页面仍按当前值工作。
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === null) {
      assignmentSubmissionEnabled.value = readEnabled()
    }
  })
}

export const experimentalFeatures = {
  assignmentSubmissionEnabled: readonly(assignmentSubmissionEnabled),
  toggleAssignmentSubmission() {
    setAssignmentSubmissionEnabled(!assignmentSubmissionEnabled.value)
  },
}
