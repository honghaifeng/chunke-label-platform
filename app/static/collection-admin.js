if (window.location.search) window.history.replaceState(null, '', window.location.pathname)
const state = { user: null, currentView: 'overview', taskStatus: 'all', batchStatus: 'all', releaseStatus: 'all', reviewStatus: 'reviewing', withdrawalStatus: 'pending_review', speakers: [], rejectingId: null, bulkReject: false, selectedReview: new Set(), currentImport: null }
const $ = id => document.getElementById(id)
const titles = { overview: '生产总览', publish: '发布采集批次', batches: '采集批次', releases: '发布记录', tasks: '录制明细', review: '录音审核', withdrawals: '提现审核', speakers: '发音人管理' }

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]))
}

function toast(message, error = false) {
  $('toast').textContent = message
  $('toast').classList.toggle('error', error)
  $('toast').hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { $('toast').hidden = true }, 3000)
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    body: options.formData || (options.body ? JSON.stringify(options.body) : undefined)
  })
  let data = {}
  try { data = await response.json() } catch (error) { data = {} }
  if (response.status === 401) {
    showLogin()
    throw new Error('请先登录管理后台')
  }
  if (!response.ok) throw new Error(data.detail || `操作失败（${response.status}）`)
  return data
}

function showLogin() {
  $('adminView').hidden = true
  $('loginView').hidden = false
}

function showAdmin() {
  $('loginView').hidden = true
  $('adminView').hidden = false
  const manager = ['platform_admin', 'project_manager'].includes(state.user.platform_role)
  document.querySelectorAll('.manager-only').forEach(element => { element.hidden = !manager })
}

function goView(view) {
  if (view === 'publish' && !['platform_admin', 'project_manager'].includes(state.user.platform_role)) return
  state.currentView = view
  document.querySelectorAll('.page-section').forEach(section => { section.hidden = section.id !== `page-${view}` })
  document.querySelectorAll('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.view === view))
  $('pageTitle').textContent = titles[view]
  if (view === 'overview') loadOverview()
  if (view === 'batches') loadBatches()
  if (view === 'releases') loadReleases()
  if (view === 'tasks') loadTasks()
  if (view === 'review') loadReview()
  if (view === 'withdrawals') loadWithdrawals()
  if (view === 'speakers') loadSpeakers()
}

function formatDuration(seconds) {
  const value = Math.round(Number(seconds) || 0)
  if (value < 3600) return `${Math.floor(value / 60)}分${value % 60}秒`
  return `${(value / 3600).toFixed(2)}小时`
}

async function loadOverview() {
  const data = await api('/api/collection/admin/overview')
  $('metricTotal').textContent = data.totalTasks
  $('metricPending').textContent = data.taskCounts.pending
  $('metricReviewing').textContent = data.reviewingCount
  $('metricApproved').textContent = data.taskCounts.approved
  $('metricDuration').textContent = formatDuration(data.approvedSeconds)
  $('reviewingDuration').textContent = `质检中时长 ${formatDuration(data.reviewingSeconds)}`
  $('metricSpeakers').textContent = `${data.approvedSpeakers} 人`
  $('reviewBadge').textContent = data.reviewingCount
  const target = Math.max(data.approvedSeconds + data.reviewingSeconds, 3600)
  $('durationProgress').style.width = `${Math.min(100, data.approvedSeconds * 100 / target)}%`
}

async function loadSpeakers() {
  const data = await api('/api/collection/admin/speakers')
  state.speakers = data.items
  $('publishSpeaker').innerHTML = '<option value="">请选择发音人</option>' + data.items.map(item =>
    `<option value="${item.id}">${escapeHtml(item.name)} · ${escapeHtml(item.dialect || '方言待完善')} · ${escapeHtml(item.qualificationLabel)}</option>`
  ).join('')
  $('speakerRows').innerHTML = data.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.speakerCode)} · ${escapeHtml(item.username)}</small></td>
    <td><strong>${escapeHtml(item.dialect || '—')}</strong><small>${escapeHtml([item.province, item.city, item.district].filter(Boolean).join(' · ') || '地区待完善')}</small></td>
    <td>${escapeHtml(item.occupation || '—')}<small>${escapeHtml(item.gender)} / ${escapeHtml(item.ageGroup)}</small></td>
    <td>${item.consentGiven ? '<span class="status status-approved">已授权</span>' : '<span class="status status-pending">未授权</span>'}</td>
    <td>${item.taskCount}</td><td><span class="status status-${item.qualificationStatus === 'approved' ? 'approved' : item.qualificationStatus === 'rejected' ? 'rejected' : 'pending'}">${escapeHtml(item.qualificationLabel)}</span></td>
    <td>${item.qualificationStatus !== 'approved' ? `<button class="row-action manager-only" onclick="reviewSpeaker(${item.id},'approved')">通过认证</button>` : `<button class="row-action danger-text manager-only" onclick="reviewSpeaker(${item.id},'pending')">暂停资格</button>`}</td>
  </tr>`).join('')
  const manager = ['platform_admin', 'project_manager'].includes(state.user.platform_role)
  document.querySelectorAll('#speakerRows .manager-only').forEach(element => { element.hidden = !manager })
}

async function reviewSpeaker(id, result) {
  try {
    await api(`/api/collection/admin/speakers/${id}/review`, { method: 'POST', body: { result } })
    toast('发音人资格已更新')
    await Promise.all([loadSpeakers(), loadOverview()])
  } catch (error) { toast(error.message, true) }
}

function togglePublishMode() {
  const targeted = $('publishMode').value === 'targeted'
  $('speakerField').hidden = !targeted
  $('publishSpeaker').required = targeted
  $('publishCopies').disabled = targeted
  $('publishCopies').value = targeted ? 1 : 10
}

function importSpeakerOptions() {
  return '<option value="">请选择对应地区发音人</option>' + state.speakers.map(item =>
    `<option value="${item.id}">${escapeHtml(item.name)} · ${escapeHtml(item.dialect || '方言待完善')} · ${escapeHtml(item.district || item.city || '地区待完善')}</option>`
  ).join('')
}

function renderImportPreview() {
  const imported = state.currentImport
  if (!imported) return
  $('importPreview').hidden = false
  $('importSummary').textContent = `识别到 ${imported.groupCount} 个地区批次、${imported.itemCount} 条语料`
  $('importFileName').textContent = `${imported.originalName} · 参考时长 ${formatDuration(imported.referenceSeconds)}`
  $('importGroupRows').innerHTML = imported.groups.map(group => {
    const preview = group.previewItems && group.previewItems.length ? group.previewItems[0].promptText : ''
    return `<tr>
      <td><strong>${escapeHtml(group.district)}</strong><small>${escapeHtml(group.region)} · ${escapeHtml(group.dialect)}</small><small class="import-prompt">${escapeHtml(preview.slice(0, 55))}${preview.length > 55 ? '…' : ''}</small></td>
      <td><strong>${group.itemCount} 条</strong><small>实体语料 ${group.entityCount} 条</small></td>
      <td>${formatDuration(group.referenceSeconds)}</td>
      <td><input class="import-copies" data-group="${group.groupId}" type="number" min="1" max="100" value="1" required></td>
      <td class="import-speaker-cell"><select class="import-speaker" data-group="${group.groupId}">${importSpeakerOptions()}</select></td>
    </tr>`
  }).join('')
  const published = imported.status === 'published'
  $('importStatusTag').textContent = published ? '已发布 · 可再次发布' : '待发布'
  $('importPublishedNote').hidden = !published
  $('importPublishButton').hidden = false
  $('importPublishButton').textContent = published ? '再次发布全部地区批次' : '发布全部地区批次'
  toggleImportMode()
}

function toggleImportMode() {
  const targeted = $('importMode').value === 'targeted'
  $('importEligibilityField').hidden = targeted
  document.querySelectorAll('.import-speaker-cell,.import-speaker-heading').forEach(element => { element.hidden = !targeted })
  document.querySelectorAll('.import-copies').forEach(input => {
    input.disabled = targeted
    if (targeted) input.value = 1
  })
}

async function uploadImport(event) {
  event.preventDefault()
  const file = $('importFile').files[0]
  if (!file) return toast('请选择甲方语料包', true)
  const formData = new FormData()
  formData.append('file', file)
  $('importUploadButton').disabled = true
  $('importUploadButton').textContent = '正在上传并识别…'
  try {
    const result = await api('/api/collection/admin/imports', { method: 'POST', formData })
    state.currentImport = result.import
    renderImportPreview()
    toast(result.idempotent ? '该语料包已导入，已打开原记录' : `识别成功：${result.import.groupCount} 个地区、${result.import.itemCount} 条语料`)
  } catch (error) { toast(error.message, true) } finally {
    $('importUploadButton').disabled = false
    $('importUploadButton').textContent = '上传并识别'
  }
}

async function publishImport() {
  const imported = state.currentImport
  if (!imported) return
  const assignmentMode = $('importMode').value
  const eligibilityMode = $('importEligibility').value
  const groups = imported.groups.map(group => ({
    groupId: group.groupId,
    copiesRequired: Number(document.querySelector(`.import-copies[data-group="${group.groupId}"]`).value),
    userId: Number(document.querySelector(`.import-speaker[data-group="${group.groupId}"]`)?.value) || 0
  }))
  if (assignmentMode === 'targeted' && groups.some(group => !group.userId)) return toast('请为每个地区选择发音人', true)
  $('importPublishButton').disabled = true
  try {
    const result = await api(`/api/collection/admin/imports/${imported.id}/publish`, { method: 'POST', body: { assignmentMode, eligibilityMode, groups } })
    imported.status = 'published'
    renderImportPreview()
    toast(`已发布 ${result.count} 个地区批次`)
    await Promise.all([loadBatches(), loadReleases(), loadTasks(), loadOverview()])
    goView('batches')
  } catch (error) { toast(error.message, true) } finally {
    $('importPublishButton').disabled = false
  }
}

async function publishTasks(event) {
  event.preventDefault()
  const prompts = $('publishPrompts').value.split('\n').map(text => text.trim()).filter(Boolean)
  if (!prompts.length) return toast('请至少输入一条语料', true)
  if (new Set(prompts).size !== prompts.length) return toast('同一批次中的语料文本不能重复', true)
  if ($('publishMode').value === 'targeted' && !$('publishSpeaker').value) return toast('定向采集请选择发音人', true)
  const body = {
    assignmentMode: $('publishMode').value,
    userId: Number($('publishSpeaker').value) || 0,
    copiesRequired: Number($('publishCopies').value), title: $('publishTitle').value.trim(),
    dialect: $('publishDialect').value.trim(), province: $('publishProvince').value.trim(),
    city: $('publishCity').value.trim(), district: $('publishDistrict').value.trim(),
    scenario: $('publishScenario').value.trim(), recommendedSeconds: Number($('publishSeconds').value),
    standardizedText: prompts.length === 1 ? $('publishStandard').value.trim() : '',
    tasks: prompts.map(promptText => ({ promptText }))
  }
  try {
    const result = await api('/api/collection/admin/batches', { method: 'POST', body })
    toast(`已发布 ${result.count} 条文本，目标 ${result.batch.targetRecordings} 份合格录音`)
    $('publishPrompts').value = ''
    $('publishStandard').value = ''
    $('publishTitle').value = ''
    $('promptCount').textContent = '0 条语料'
    await Promise.all([loadBatches(), loadReleases(), loadTasks(), loadOverview()])
    goView('batches')
  } catch (error) { toast(error.message, true) }
}

async function loadBatches() {
  const query = new URLSearchParams({ status: state.batchStatus, keyword: $('batchKeyword').value.trim() })
  const data = await api(`/api/collection/admin/batches?${query}`)
  $('batchRows').innerHTML = data.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.batchNo)} · ${escapeHtml(item.scenario)}</small></td>
    <td>${escapeHtml(item.dialect || '—')}<small>${escapeHtml(item.region || '地区待完善')}</small></td>
    <td><strong>${item.textCount} 条 × ${item.copiesRequired} 份</strong><small>目标 ${item.targetRecordings} 份合格录音</small></td>
    <td>${item.claimedSeats} / ${item.copiesRequired}<small>剩余 ${item.remainingSeats} 个名额</small></td>
    <td><strong>${item.approvedRecordings} / ${item.targetRecordings}</strong><small>${item.completionPercent}% · 质检中 ${item.taskCounts.submitted} · 返修 ${item.taskCounts.rejected}</small><div class="table-progress"><i style="width:${item.completionPercent}%"></i></div></td>
    <td><span class="status status-${item.status === 'completed' ? 'approved' : 'pending'}">${escapeHtml(item.statusLabel)}</span></td>
    <td class="batch-actions"><button class="row-action" onclick="openBatch(${item.id})">查看详情</button>${item.sourceImportId && item.approvedRecordings ? `<a class="row-action export-link" href="/api/collection/admin/imports/${item.sourceImportId}/export">导出交付</a>` : ''}${item.status === 'completed' ? item.vendorUrl ? `<a class="row-action export-link" href="${item.vendorUrl}" target="_blank" rel="noopener">进入标注平台</a>` : `<button class="row-action manager-only" onclick="publishVendor(${item.id})">发布到标注平台</button>` : ''}</td>
  </tr>`).join('')
  $('batchEmpty').hidden = data.items.length > 0
  const manager = ['platform_admin', 'project_manager'].includes(state.user.platform_role)
  document.querySelectorAll('#batchRows .manager-only').forEach(element => { element.hidden = !manager })
}

async function publishVendor(id) {
  if (!confirm('确认将该批次的合格录音发布到供应商标注平台？')) return
  try {
    const data = await api(`/api/collection/admin/batches/${id}/publish-vendor`, { method: 'POST', body: {} })
    toast(data.idempotent ? '该批次已在标注平台，无需重复发布' : `已发布 ${data.taskCount} 条音频任务到标注平台`)
    await Promise.all([loadBatches(), loadReleases()])
  } catch (error) { toast(error.message, true) }
}

function formatDate(value) {
  return String(value || '').replace('T', ' ').slice(0, 16) || '—'
}

async function loadReleases() {
  const query = new URLSearchParams({ status: state.releaseStatus, keyword: $('releaseKeyword').value.trim() })
  const importQuery = new URLSearchParams({ keyword: $('releaseKeyword').value.trim() })
  const [releases, imports] = await Promise.all([
    api(`/api/collection/admin/releases?${query}`),
    api(`/api/collection/admin/imports?${importQuery}`)
  ])
  $('releaseRows').innerHTML = releases.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.releaseNo)}</strong><small>${item.sourceType === 'import' ? '语料包' : '手工创建'} · ${escapeHtml(item.originalName)}</small></td>
    <td>${item.assignmentMode === 'public' ? '公开领取' : '定向发布'}</td>
    <td>${item.batchCount} 个<small>目标 ${item.targetRecordings} 份</small></td>
    <td><strong>${item.approvedRecordings} / ${item.targetRecordings}</strong><small>${item.completionPercent}% · ${escapeHtml(item.statusLabel)}</small><div class="table-progress"><i style="width:${item.completionPercent}%"></i></div></td>
    <td>${escapeHtml(item.createdByName)}</td><td>${formatDate(item.createdAt)}</td>
    <td><button class="row-action" onclick="openRelease(${item.id})">查看批次</button>${item.exportUrl ? `<a class="row-action export-link" href="${item.exportUrl}">导出交付</a>` : ''}</td>
  </tr>`).join('')
  $('releaseEmpty').hidden = releases.items.length > 0
  $('importRows').innerHTML = imports.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.importNo)}</strong><small>${escapeHtml(item.originalName)}</small></td>
    <td>${item.groupCount} 个地区<small>${item.itemCount} 条语料</small></td>
    <td>${item.releaseCount} 轮<small>${item.batchCount} 个批次</small></td>
    <td><strong>${item.approvedRecordings} / ${item.targetRecordings}</strong><small>${item.releaseCount ? '已发布' : '待发布'}</small></td>
    <td>${escapeHtml(item.createdByName)}</td><td>${formatDate(item.createdAt)}</td>
    <td><button class="row-action manager-only" onclick="republishImport(${item.id})">再次发布</button>${item.approvedRecordings ? `<a class="row-action export-link" href="${item.exportUrl}">导出交付</a>` : ''}</td>
  </tr>`).join('')
  $('importEmpty').hidden = imports.items.length > 0
  const manager = ['platform_admin', 'project_manager'].includes(state.user.platform_role)
  document.querySelectorAll('#importRows .manager-only').forEach(element => { element.hidden = !manager })
}

async function openRelease(id) {
  $('batchModal').hidden = false
  $('batchDetailTitle').textContent = '正在读取发布记录'
  $('batchDetailSummary').textContent = ''
  $('batchDetailContent').innerHTML = '<div class="empty">正在汇总本轮批次…</div>'
  try {
    const data = await api(`/api/collection/admin/releases/${id}`)
    const release = data.release
    $('batchDetailTitle').textContent = release.releaseNo
    $('batchDetailSummary').textContent = `${release.createdByName} · ${formatDate(release.createdAt)} · 合格 ${release.approvedRecordings}/${release.targetRecordings}`
    const rows = release.batches.map(item => `<tr><td><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.batchNo)}</small></td><td>${escapeHtml(item.region)}</td><td>${item.textCount} 条 × ${item.copiesRequired} 份</td><td>${item.approvedRecordings} / ${item.targetRecordings}</td><td><span class="status status-${item.status === 'completed' ? 'approved' : 'pending'}">${escapeHtml(item.statusLabel)}</span></td><td><button class="row-action" onclick="openBatch(${item.id})">详情</button></td></tr>`).join('')
    $('batchDetailContent').innerHTML = `<h4>本轮发布批次</h4><table><thead><tr><th>批次</th><th>地区</th><th>语料配置</th><th>合格进度</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`
  } catch (error) {
    $('batchDetailContent').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`
  }
}

async function republishImport(id) {
  try {
    const data = await api(`/api/collection/admin/imports/${id}`)
    state.currentImport = data.import
    goView('publish')
    renderImportPreview()
  } catch (error) { toast(error.message, true) }
}

async function openBatch(id) {
  $('batchModal').hidden = false
  $('batchDetailTitle').textContent = '正在读取批次详情'
  $('batchDetailSummary').textContent = ''
  $('batchDetailContent').innerHTML = '<div class="empty">正在统计每条文本的合格份数…</div>'
  try {
    const data = await api(`/api/collection/admin/batches/${id}`)
    const batch = data.batch
    $('batchDetailTitle').textContent = batch.title
    $('batchDetailSummary').textContent = `${batch.batchNo} · 合格 ${batch.approvedRecordings}/${batch.targetRecordings}`
    const assignments = batch.assignments.map(item => `<tr><td>${escapeHtml(item.speakerName)}<small>${escapeHtml(item.speakerUsername)}</small></td><td>${item.progress.approved} / ${item.progress.total}</td><td>质检中 ${item.progress.submitted} · 返修 ${item.progress.rejected} · 待录 ${item.progress.pending}</td><td><span class="status status-${item.status}">${escapeHtml(item.statusLabel)}</span></td></tr>`).join('')
    const items = batch.items.map(item => `<tr><td>${item.position}</td><td>${escapeHtml(item.promptText)}<small>${item.referenceSeconds ? `参考 ${item.referenceSeconds} 秒` : ''}${item.entity ? ` · 实体：${escapeHtml(item.entity)}` : ''}${item.sourceRow ? ` · 原表第 ${item.sourceRow} 行` : ''}</small></td><td>质检中 ${item.submittedCount} · 返修 ${item.rejectedCount} · 待录 ${item.pendingCount}</td><td><strong class="${item.completed ? 'text-complete' : ''}">${item.approvedCount} / ${item.targetCount}</strong></td></tr>`).join('')
    $('batchDetailContent').innerHTML = `<h4>发音人任务</h4><table><thead><tr><th>发音人</th><th>已通过</th><th>个人进度</th><th>状态</th></tr></thead><tbody>${assignments || '<tr><td colspan="4">暂无人领取</td></tr>'}</tbody></table><h4>逐条文本进度</h4><table><thead><tr><th>序号</th><th>语料</th><th>当前状态</th><th>合格份数</th></tr></thead><tbody>${items}</tbody></table>`
  } catch (error) {
    $('batchDetailContent').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`
  }
}

async function loadTasks() {
  const query = new URLSearchParams({ status: state.taskStatus, keyword: $('taskKeyword').value.trim() })
  const data = await api(`/api/collection/admin/tasks?${query}`)
  $('taskRows').innerHTML = data.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.taskNo)}</strong><small>${escapeHtml(item.scenario)} · 建议 ${item.recommendedSeconds} 秒</small></td>
    <td>${escapeHtml(item.promptText)}</td><td>${escapeHtml(item.speakerName)}<small>${escapeHtml(item.speakerUsername)}</small></td>
    <td>${escapeHtml(item.dialect || '—')}<small>${escapeHtml(item.region || '地区待完善')}</small></td>
    <td><span class="status status-${item.status}">${escapeHtml(item.statusLabel)}</span></td><td>${item.recordingCount} 次</td>
    <td>${item.status === 'pending' ? `<button class="row-action danger-text manager-only" onclick="withdrawTask(${item.id})">撤回</button>` : '—'}</td>
  </tr>`).join('')
  $('taskEmpty').hidden = data.items.length > 0
  const manager = ['platform_admin', 'project_manager'].includes(state.user.platform_role)
  document.querySelectorAll('#taskRows .manager-only').forEach(element => { element.hidden = !manager })
}

async function withdrawTask(id) {
  if (!confirm('确认撤回这条待录制任务？')) return
  try {
    await api(`/api/collection/admin/tasks/${id}`, { method: 'DELETE' })
    toast('任务已撤回')
    await Promise.all([loadTasks(), loadOverview()])
  } catch (error) { toast(error.message, true) }
}

async function loadReview() {
  const data = await api(`/api/collection/admin/recordings?status=${state.reviewStatus}`)
  state.reviewItems = data.items
  state.selectedReview.clear()
  updateReviewSelection()
  $('reviewBulkBar').hidden = state.reviewStatus !== 'reviewing'
  if (state.reviewStatus === 'reviewing') $('reviewBadge').textContent = data.total
  $('reviewList').innerHTML = data.items.map(item => {
    const issues = (item.issues || []).map(issue => issue.message).join('；')
    return `<article class="panel review-card ${state.selectedReview.has(item.id) ? 'selected' : ''}" data-review-card="${item.id}" onclick="toggleReviewCard(${item.id},this)">
      <div><div class="review-meta"><span class="status status-${item.status}">${item.status === 'reviewing' ? '待审核' : item.status === 'approved' ? '已通过' : '已返修'}</span><span class="soft-tag">${escapeHtml(item.dialect)}</span></div>
        <strong>${escapeHtml(item.taskNo)}</strong><p class="review-prompt">${escapeHtml(item.promptText)}</p><small>${escapeHtml(item.speakerName)} · ${escapeHtml(item.district || '地区待完善')}</small>
        ${issues ? `<p class="issue-list">机检提示：${escapeHtml(issues)}</p>` : ''}${item.reviewComment ? `<p class="issue-list">质检意见：${escapeHtml(item.reviewComment)}</p>` : ''}</div>
      <div><audio class="review-audio" controls preload="metadata" src="${item.audioUrl}" onclick="event.stopPropagation()"></audio><div class="audio-spec">${item.sampleRate}Hz · ${item.bitDepth}bit · ${item.channels}声道 · ${item.duration}秒 · ${(item.fileSize / 1024 / 1024).toFixed(2)}MB</div></div>
      <div class="review-actions">${item.status === 'reviewing' ? `<button class="primary" onclick="reviewRecording(${item.id},'approved','',event)">通过</button><button class="danger" onclick="openReject(${item.id},event)">返修</button>` : ''}</div>
    </article>`
  }).join('')
  $('reviewEmpty').hidden = data.items.length > 0
}

function updateReviewSelection() {
  const count = state.selectedReview.size
  $('reviewSelection').textContent = `点击卡片选择 · 已选 ${count} 条`
  $('bulkApprove').disabled = !count
  $('bulkReject').disabled = !count
}

function toggleReviewCard(id, card) {
  if (state.selectedReview.has(id)) {
    state.selectedReview.delete(id)
    card.classList.remove('selected')
  } else {
    state.selectedReview.add(id)
    card.classList.add('selected')
  }
  updateReviewSelection()
}

async function reviewRecording(id, result, comment = '', event) {
  if (event) event.stopPropagation()
  try {
    await api(`/api/collection/admin/recordings/${id}/review`, { method: 'POST', body: { result, comment } })
    toast(result === 'approved' ? '录音已通过质检' : '已退回发音人返修')
    await Promise.all([loadReview(), loadOverview(), loadBatches(), loadReleases(), loadTasks()])
  } catch (error) { toast(error.message, true) }
}

async function executeBulkReview(result, comment = '') {
  const ids = [...state.selectedReview]
  if (!ids.length) return toast('请先选择待审核录音', true)
  if (result === 'approved' && !confirm(`确认通过选中的 ${ids.length} 条录音？`)) return
  try {
    const data = await api('/api/collection/admin/recordings/bulk-review', { method: 'POST', body: { ids, result, comment } })
    state.selectedReview.clear()
    $('rejectModal').hidden = true
    toast(result === 'approved' ? `已通过 ${data.count} 条录音` : `已退回 ${data.count} 条录音返修`)
    await Promise.all([loadReview(), loadOverview(), loadBatches(), loadReleases(), loadTasks()])
  } catch (error) { toast(error.message, true) }
}

function openReject(id, event) {
  if (event) event.stopPropagation()
  state.bulkReject = false
  state.rejectingId = id
  $('rejectComment').value = ''
  $('rejectModal').hidden = false
  $('rejectComment').focus()
}

function openBulkReject() {
  if (!state.selectedReview.size) return toast('请先选择待审核录音', true)
  state.bulkReject = true
  $('rejectComment').value = ''
  $('rejectModal').hidden = false
  $('rejectComment').focus()
}

function submitReject(comment) {
  if (state.bulkReject) return executeBulkReview('rejected', comment)
  return reviewRecording(state.rejectingId, 'rejected', comment)
}

const withdrawalStatusLabels = {
  pending_review: '待审核', approved: '待付款', transferring: '待用户收款',
  paid: '已到账', failed: '付款失败', rejected: '已拒绝', cancelled: '已取消'
}

async function loadWithdrawals() {
  const data = await api(`/api/collection/payments/admin/withdrawals?status=${state.withdrawalStatus}`)
  $('withdrawalRows').innerHTML = data.items.map(item => `<tr>
    <td><strong>${escapeHtml(item.speakerName)}</strong><small>${escapeHtml(item.id)}</small></td>
    <td>${item.tokenAmount}</td><td>¥${(item.amountFen / 100).toFixed(2)}</td>
    <td><span class="status status-${item.status === 'paid' ? 'approved' : item.status === 'pending_review' ? 'pending' : item.status === 'rejected' || item.status === 'failed' ? 'rejected' : 'submitted'}">${withdrawalStatusLabels[item.status] || item.status}</span></td>
    <td>${escapeHtml(item.createdAt)}</td>
    <td>${item.status === 'pending_review' ? `<button class="row-action" onclick="reviewWithdrawal('${item.id}','approved')">通过</button><button class="row-action danger-text" onclick="reviewWithdrawal('${item.id}','rejected')">拒绝</button>` : item.status === 'approved' ? `<button class="row-action" onclick="transferWithdrawal('${item.id}')">发起微信付款</button>` : '—'}</td>
  </tr>`).join('')
  $('withdrawalEmpty').hidden = data.items.length > 0
}

async function reviewWithdrawal(id, result) {
  const comment = result === 'rejected' ? prompt('请填写拒绝原因（必填）') || '' : ''
  if (result === 'rejected' && !comment) return
  try {
    await api(`/api/collection/payments/admin/withdrawals/${id}/review`, { method: 'POST', body: { result, comment } })
    toast('提现审核已更新')
    await loadWithdrawals()
  } catch (error) { toast(error.message, true) }
}

async function transferWithdrawal(id) {
  if (!confirm('确认按提现金额发起微信付款？')) return
  try {
    await api(`/api/collection/payments/admin/withdrawals/${id}/transfer`, { method: 'POST' })
    toast('微信付款单已创建，等待用户确认收款')
    await loadWithdrawals()
  } catch (error) { toast(error.message, true) }
}

async function init() {
  try {
    const me = await api('/api/me')
    state.user = me.user
    $('currentUser').textContent = `${me.user.name} · ${me.role_label}`
    showAdmin()
    togglePublishMode()
    await Promise.all([loadOverview(), loadSpeakers(), loadBatches(), loadReleases(), loadTasks(), loadReview(), loadWithdrawals()])
  } catch (error) {
    if (!$('loginView').hidden) return
    toast(error.message, true)
  }
}

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault()
  $('loginError').textContent = ''
  try {
    const result = await api('/api/login', { method: 'POST', body: { username: $('loginUsername').value.trim(), password: $('loginPassword').value } })
    state.user = result.user
    await init()
  } catch (error) { $('loginError').textContent = error.message }
})
$('fillAdmin').addEventListener('click', () => { $('loginUsername').value = 'admin'; $('loginPassword').value = 'chunke123' })
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); showLogin() })
$('publishForm').addEventListener('submit', publishTasks)
$('publishForm').addEventListener('reset', () => { setTimeout(togglePublishMode) })
$('importUploadForm').addEventListener('submit', uploadImport)
$('importMode').addEventListener('change', toggleImportMode)
$('importPublishButton').addEventListener('click', publishImport)
$('publishPrompts').addEventListener('input', () => { $('promptCount').textContent = `${$('publishPrompts').value.split('\n').filter(text => text.trim()).length} 条语料` })
$('taskSearch').addEventListener('click', loadTasks)
$('taskKeyword').addEventListener('keydown', event => { if (event.key === 'Enter') loadTasks() })
$('batchSearch').addEventListener('click', loadBatches)
$('batchKeyword').addEventListener('keydown', event => { if (event.key === 'Enter') loadBatches() })
$('releaseSearch').addEventListener('click', loadReleases)
$('releaseKeyword').addEventListener('keydown', event => { if (event.key === 'Enter') loadReleases() })
$('batchClose').addEventListener('click', () => { $('batchModal').hidden = true })
$('reviewRefresh').addEventListener('click', loadReview)
$('reviewSelectAll').addEventListener('click', () => {
  const reviewingIds = state.reviewItems.filter(item => item.status === 'reviewing').map(item => item.id)
  const allSelected = reviewingIds.length && reviewingIds.every(id => state.selectedReview.has(id))
  reviewingIds.forEach(id => { if (allSelected) state.selectedReview.delete(id); else state.selectedReview.add(id) })
  document.querySelectorAll('.review-card').forEach(card => { card.classList.toggle('selected', !allSelected) })
  updateReviewSelection()
})
$('bulkApprove').addEventListener('click', () => executeBulkReview('approved'))
$('bulkReject').addEventListener('click', openBulkReject)
$('speakerRefresh').addEventListener('click', loadSpeakers)
$('batchFilters').addEventListener('click', event => { if (!event.target.dataset.status) return; state.batchStatus = event.target.dataset.status; document.querySelectorAll('#batchFilters button').forEach(button => button.classList.toggle('active', button === event.target)); loadBatches() })
$('releaseFilters').addEventListener('click', event => { if (!event.target.dataset.status) return; state.releaseStatus = event.target.dataset.status; document.querySelectorAll('#releaseFilters button').forEach(button => button.classList.toggle('active', button === event.target)); loadReleases() })
$('taskFilters').addEventListener('click', event => { if (!event.target.dataset.status) return; state.taskStatus = event.target.dataset.status; document.querySelectorAll('#taskFilters button').forEach(button => button.classList.toggle('active', button === event.target)); loadTasks() })
$('reviewFilters').addEventListener('click', event => { if (!event.target.dataset.status) return; state.reviewStatus = event.target.dataset.status; document.querySelectorAll('#reviewFilters button').forEach(button => button.classList.toggle('active', button === event.target)); loadReview() })
$('withdrawalFilters').addEventListener('click', event => { if (!event.target.dataset.status) return; state.withdrawalStatus = event.target.dataset.status; document.querySelectorAll('#withdrawalFilters button').forEach(button => button.classList.toggle('active', button === event.target)); loadWithdrawals() })
$('withdrawalRefresh').addEventListener('click', loadWithdrawals)
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => goView(button.dataset.view)))
document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => goView(button.dataset.go)))
$('rejectCancel').addEventListener('click', () => { $('rejectModal').hidden = true })
$('rejectForm').addEventListener('submit', event => { event.preventDefault(); const comment = $('rejectComment').value.trim(); if (!comment) return; submitReject(comment) })

let refreshTimer
function refreshCurrentView() {
  if (!state.user || document.hidden) return
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => goView(state.currentView), 200)
}
window.addEventListener('focus', refreshCurrentView)
document.addEventListener('visibilitychange', refreshCurrentView)

init()
