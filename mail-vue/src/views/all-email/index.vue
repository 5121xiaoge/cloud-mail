<template>
  <div class="email-list-box">
    <emailScroll ref="sysEmailScroll"
                 :get-emailList="getEmailList"
                 :email-delete="allEmailDelete"
                 :star-add="starAdd"
                 :star-cancel="starCancel"
                 :show-star="false"
                 show-user-info
                 show-status
                 actionLeft="4px"
                 :show-account-icon="false"
                 :time-sort="params.timeSort"
                 :item-height="65"
                 @jump="jumpContent"
                 @refresh-before="refreshBefore"
                 @right-search="rightSearch"
                 @list-ready="onListReady"
                 :type="'all-email'"

    >
      <template #first>
        <el-input
            v-model="searchValue"
            :placeholder="$t('searchByContent')"
            class="search-input"
        >
          <template #prefix>
            <div @click.stop="openSelect">
              <el-select
                  ref="mySelect"
                  v-model="params.searchType"
                  :placeholder="$t('select')"
                  class="select"
              >
                <el-option key="3" :label="$t('sender')" :value="'name'"/>
                <el-option key="4" :label="$t('subject')" :value="'subject'"/>
                <el-option key="1" :label="$t('user')" :value="'user'"/>
                <el-option key="2" :label="$t('selectEmail')" :value="'account'"/>
              </el-select>
              <div class="search-type">
                <span>{{ selectTitle }}</span>
                <Icon class="setting-icon" icon="mingcute:down-small-fill" width="20" height="20"/>
              </div>
            </div>
          </template>
        </el-input>
        <el-select v-model="params.type" placeholder="Select" class="status-select" @change="typeSelectChange">
          <el-option key="1" :label="$t('all')" value="all"/>
          <el-option key="3" :label="$t('received')" value="receive"/>
          <el-option key="2" :label="$t('sent')" value="send"/>
          <el-option key="4" :label="$t('selectDeleted')" value="delete"/>
          <el-option key="4" :label="$t('noRecipientTitle')" value="noone"/>
        </el-select>
        <button type="button" class="icon-button" :aria-label="$t('search')" :title="$t('search')" @click="search">
          <Icon icon="iconoir:search" width="20"/>
        </button>
        <button type="button" class="icon-button" :aria-label="$t('sortTime')" :title="$t('sortTime')" @click="changeTimeSort">
          <Icon :icon="params.timeSort === 0 ? 'material-symbols-light:timer-arrow-down-outline' : 'material-symbols-light:timer-arrow-up-outline'" width="28"/>
        </button>
        <button type="button" class="icon-button" :aria-label="$t('clearEmail')" :title="$t('clearEmail')" @click="openBathDelete">
          <Icon icon="fluent:broom-sparkle-16-regular" width="22"/>
        </button>
      </template>
    </emailScroll>
    <el-dialog v-model="showBathDelete" :title="$t('clearEmail')" width="335"
               @closed="closedClear">
      <div class="clear-email">
        <el-input v-model="clearParams.sendName" :placeholder="$t('sender')"/>
        <el-input v-model="clearParams.subject" :placeholder="$t('subject')"/>
        <el-input v-model="clearParams.sendEmail" :placeholder="$t('sendEmailAddress')"/>
        <el-input v-model="clearParams.toEmail" :placeholder="$t('toEmail')"/>
        <el-date-picker popper-class="my-date-picker"
                        v-model="clearTime"
                        type="daterange"
                        :teleported="false"
                        unlink-panels
                        :range-separator="t('to')"
                        size="default"
        />
        <div class="clear-button">
          <el-select v-model="clearParams.type" style="width: 200px">
            <el-option key="eq" :label="t('equal')" value="eq"/>
            <el-option key="left" :label="t('leading')" value="left"/>
            <el-option key="include" :label="t('include')" value="include"/>
          </el-select>
          <el-button :loading="clearLoading" type="primary" @click="batchDelete">{{ t('clear') }}</el-button>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup>
import {starAdd, starCancel} from "@/request/star.js";
import emailScroll from "@/components/email-scroll/index.vue"
import {computed, defineOptions, reactive, ref, watch, onMounted, onUnmounted} from "vue";
import {
  allEmailList,
  allEmailDelete,
  allEmailBatchDelete,
  allEmailLatest
} from "@/request/all-email.js";
import {Icon} from "@iconify/vue";
import router from "@/router/index.js";
import {useI18n} from 'vue-i18n';
import {toUtc} from "@/utils/day.js";
import {allEmailWs, isAutoRefreshEnabled} from "@/websocket/client.js";
import {useSettingStore} from "@/store/setting.js";
import { useRoute } from 'vue-router'

defineOptions({
  name: 'all-email'
})

const route = useRoute()
const {t} = useI18n();
const settingStore = useSettingStore();
const clearTime = ref('')
const sysEmailScroll = ref({})
const searchValue = ref('')
const mySelect = ref()
const showBathDelete = ref(false)
const clearLoading = ref(false)

onMounted(() => {
  allEmailWs.start({
    isEnabled: () => route.name === 'all-email' && isAutoRefreshEnabled(settingStore.settings.autoRefresh),
    onMessage: scheduleLatest,
    onReconnect: scheduleLatest,
  });
})
watch(() => [route.name, settingStore.settings.autoRefresh], () => allEmailWs.sync())

const openSelect = () => {
  mySelect.value.toggleMenu()
}

const params = reactive({
  timeSort: 0,
  type: 'receive',
  userEmail: null,
  accountEmail: null,
  name: null,
  subject: null,
  searchType: 'name'
})

const clearParams = reactive({
  subject: '',
  sendEmail: '',
  sendName: '',
  toEmail: '',
  type: 'eq',
})

function resetClearParams() {
  clearParams.subject = ''
  clearParams.sendEmail = ''
  clearParams.sendName = ''
  clearParams.toEmail = ''
}

function closedClear() {
  resetClearParams()
  clearParams.type = 'eq'
  clearTime.value = null
}

const selectTitle = computed(() => {
  if (params.searchType === 'user') return t('user')
  if (params.searchType === 'account') return t('selectEmail')
  if (params.searchType === 'name') return t('sender')
  if (params.searchType === 'subject') return t('subject')
})

const paramsStar = localStorage.getItem('all-email-params')
if (paramsStar) {
  try {
    const locaParams = JSON.parse(paramsStar)
    if (['all', 'receive', 'send', 'delete', 'noone'].includes(locaParams.type)) params.type = locaParams.type
    params.timeSort = locaParams.timeSort === 1 ? 1 : 0
    if (['name', 'subject', 'user', 'account'].includes(locaParams.searchType)) params.searchType = locaParams.searchType
  } catch {}
}

watch(() => params, () => {
  localStorage.setItem('all-email-params', JSON.stringify(params))
}, {
  deep: true
})

function openBathDelete() {
  showBathDelete.value = true
}

async function batchDelete() {
  const request = {...clearParams}
  const range = clearTime.value
  if (range?.length === 2) {
    const end = new Date(range[1])
    end.setDate(end.getDate() + 1)
    request.startTime = toUtc(range[0]).format("YYYY-MM-DD HH:mm:ss")
    request.endTime = toUtc(end).format("YYYY-MM-DD HH:mm:ss")
  }

  if (!request.sendEmail && !request.sendName && !request.subject && !request.toEmail && !request.startTime) {
    showBathDelete.value = false
    return
  }

  try {
    await ElMessageBox.confirm(
      t('delAllConfirm'),
      {
        confirmButtonText: t('confirm'),
        cancelButtonText: t('cancel'),
        type: 'warning',
      }
    )
  } catch {
    return
  }
  clearLoading.value = true
  try {
    await allEmailBatchDelete(request)
    ElMessage({
      message: t('clearSuccess'),
      type: "success",
      plain: true
    })
    resetClearParams()
    clearTime.value = null
    sysEmailScroll.value.refreshList()
  } catch {
    // 请求失败由通用请求处理器提示，保留筛选条件以便重试。
  } finally {
    clearLoading.value = false
  }
}

function rightSearch(type, value) {
  params.searchType = type;
  searchValue.value = value;
  search();
}

function refreshBefore() {
  searchValue.value = null
  params.timeSort = 0
  params.type = 'receive'
  params.userEmail = null
  params.accountEmail = null
  params.name = null
  params.subject = null
  params.searchType = 'name'
}

function search() {

  params.userEmail = null
  params.accountEmail = null
  params.name = null
  params.subject = null

  if (params.searchType === 'user') {
    params.userEmail = searchValue.value
  }

  if (params.searchType === 'account') {
    params.accountEmail = searchValue.value
  }

  if (params.searchType === 'name') {
    params.name = searchValue.value
  }

  if (params.searchType === 'subject') {
    params.subject = searchValue.value
  }

  sysEmailScroll.value.refreshList();
}

function changeTimeSort() {
  params.timeSort = params.timeSort ? 0 : 1
  search()
}

function typeSelectChange() {
  search()
}

function jumpContent(email) {
  router.push({name: 'content', params: {mailbox: 'all-mail', emailId: email.emailId}})
}


function getEmailList(emailId, size, signal) {
  return allEmailList({emailId, size, ...params, full: 0, deliveryCursor: 1}, signal)
}

let disposed = false
let pullTimer
let pulling = false
let pullAgain = false
let waitingForList = false
onUnmounted(() => { disposed = true; window.clearTimeout(pullTimer); allEmailWs.stop() })

function scheduleLatest() {
  window.clearTimeout(pullTimer)
  pullTimer = window.setTimeout(pullLatest, 150)
}

function onListReady() {
  if (waitingForList) {
    waitingForList = false
    scheduleLatest()
  }
}

async function pullLatest() {
  if (pulling) { pullAgain = true; return }
  if (disposed || route.name !== 'all-email' || !isAutoRefreshEnabled(settingStore.settings.autoRefresh)) return
  if (!sysEmailScroll.value?.latestEmail) {
    waitingForList = true
    return
  }
  if (params.type !== 'receive' || params.userEmail || params.accountEmail || params.name || params.subject) {
    sysEmailScroll.value.refreshList()
    return
  }
  const signature = JSON.stringify(params)
  pulling = true
  try {
    let list
    do {
      const cursor = sysEmailScroll.value.latestEmail
      list = await allEmailLatest(cursor)
      if (disposed || route.name !== 'all-email' || signature !== JSON.stringify(params)) return
      if (sysEmailScroll.value.latestEmail !== cursor) {
        pullAgain = true
        return
      }
      for (const email of list) sysEmailScroll.value.addItem(email)
      const next = sysEmailScroll.value.latestEmail
      const cursorKey = cursor.deliveryId == null ? 'emailId' : 'deliveryId'
      if (!(next?.[cursorKey] > cursor[cursorKey])) break
    } while (list.length >= 50)
  } catch (error) {
    if (error.code === 401 || error.code === 403) {
      settingStore.settings.autoRefresh = 1
      allEmailWs.sync()
    }
  } finally {
    pulling = false
    if (pullAgain) { pullAgain = false; scheduleLatest() }
  }
}

</script>
<style>

@media (max-width: 767px) {
  .el-date-range-picker .el-picker-panel__body {
    min-width: auto;

  }

  .my-date-picker::after {
    content: "";
    position: absolute; /* 脱离文档流，不会撑开 */
    left: 0;
    right: 0;
    height: 20px;
    background: transparent; /* 方便看效果 */
  }

  .el-date-range-picker__content {
    width: 100%;
  }

  .el-date-range-picker {
    width: 300px;
  }

  .el-tooltip .el-picker_popper {
    padding-bottom: 200px;
  }

  .el-date-range-picker__content.is-left {
    border-right: 0;
  }
}

</style>
<style scoped lang="scss">
.email-list-box {
  height: 100%;
  width: 100%;
  overflow: hidden;
}


.search {
  padding-top: 5px;
  padding-bottom: 5px;
}

.select {
  position: absolute;
  width: 40px;
  opacity: 0;
  pointer-events: none;
}

.search-type {
  display: flex;
  color: var(--el-text-color-regular);
}

:deep(.header-actions) {
  padding-top: 8px;
  padding-bottom: 8px;
}

.search-input {
  width: 100%;
  max-width: 280px;
  min-width: 0;

  .setting-icon {
    position: relative;
    top: 3px;
  }
}

.clear-email {
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.clear-button {
  display: flex;
  align-items: center;
  gap: 15px;

  .el-button {
    width: 100%;
  }
}

.status-select {
  margin-bottom: 2px;
  width: 102px;

  :deep(.el-select__wrapper) {
    min-height: 28px;
  }
}

.input-with-select {
  max-width: 200px;
  border-radius: 0 4px 4px 0;
}

:deep(.input-with-select .el-input-group__append) {
  background-color: var(--el-fill-color-blank);
}

:deep(.el-select__wrapper) {
  padding: 2px 10px;
  min-height: 28px;
}

:deep(.el-date-editor.el-input__wrapper) {
  width: 303px;
}

.icon {
  cursor: pointer;
}

@media (max-width: 767px) {
  :deep(.header-actions) {
    grid-template-columns: 44px minmax(0, 1fr);
    align-items: start;
    padding: 4px 8px;
  }
  :deep(.header-right) { display: none; }
  :deep(.header-left) { gap: 4px; }
  .search-input { flex: 1 1 100%; max-width: none; }
  .status-select { width: 110px; margin: 0; }
  :deep(.el-date-editor.el-input__wrapper) { width: 100%; }
}
</style>
