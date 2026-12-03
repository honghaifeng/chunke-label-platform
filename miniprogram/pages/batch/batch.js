const { request } = require('../../utils/request')

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'todo', label: '待处理' },
  { key: 'submitted', label: '质检中' },
  { key: 'rejected', label: '待返修' },
  { key: 'approved', label: '已通过' }
]

Page({
  data: {
    loading: true,
    assignment: null,
    tasks: [],
    visibleTasks: [],
    filters: FILTERS,
    activeFilter: 'all',
    continueText: '继续采集'
  },

  onLoad(options) {
    this.assignmentId = Number(options.id)
    if (!this.assignmentId) {
      wx.showToast({ title: '采集任务编号不正确', icon: 'none' })
    }
  },

  onShow() {
    if (this.assignmentId) this.loadAssignment()
  },

  onPullDownRefresh() {
    this.loadAssignment().finally(() => wx.stopPullDownRefresh())
  },

  async loadAssignment() {
    try {
      const result = await request(`/api/collection/assignments/${this.assignmentId}`)
      const assignment = result.assignment
      const tasks = assignment.tasks || []
      const nextTask = tasks.find(task => task.id === assignment.nextTaskId)
      this.setData({
        assignment,
        tasks,
        loading: false,
        continueText: nextTask && nextTask.status === 'rejected' ? '优先处理返修' : '继续采集'
      })
      this.applyFilter(this.data.activeFilter)
      wx.setNavigationBarTitle({ title: assignment.title })
    } catch (error) {
      this.setData({ loading: false })
      wx.showToast({ title: error.message, icon: 'none' })
    }
  },

  changeFilter(event) {
    this.applyFilter(event.currentTarget.dataset.key)
  },

  applyFilter(filter) {
    const tasks = this.data.tasks
    const count = status => tasks.filter(task => task.status === status).length
    const filters = FILTERS.map(item => ({
      ...item,
      count: item.key === 'all' ? tasks.length : item.key === 'todo' ? count('pending') + count('rejected') : count(item.key)
    }))
    const visibleTasks = filter === 'all' ? tasks : filter === 'todo'
      ? tasks.filter(task => ['pending', 'rejected'].includes(task.status))
      : tasks.filter(task => task.status === filter)
    this.setData({ activeFilter: filter, filters, visibleTasks })
  },

  continueTask() {
    const taskId = this.data.assignment && this.data.assignment.nextTaskId
    if (taskId) wx.navigateTo({ url: `/pages/record/record?id=${taskId}` })
  },

  openTask(event) {
    const taskId = Number(event.currentTarget.dataset.id)
    wx.navigateTo({ url: `/pages/record/record?id=${taskId}` })
  }
})
