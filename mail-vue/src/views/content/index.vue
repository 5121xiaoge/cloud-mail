<template>
  <div class="box" v-if="email">
    <div class="header-actions">
      <button type="button" class="icon-button" :aria-label="$t('back')" :title="$t('back')" @click="handleBack">
        <Icon icon="material-symbols-light:arrow-back-ios-new" width="20"/>
      </button>
      <button v-if="hasPerm(allMail ? 'all-email:delete' : 'email:delete')" type="button" class="icon-button" :aria-label="$t('delete')" :title="$t('delete')" @click="handleDelete">
        <Icon icon="uiw:delete" width="16"/>
      </button>
      <button type="button" class="icon-button" v-if="!allMail" :aria-label="$t('star')" :title="$t('star')"
              :aria-pressed="!!email.isStar" :disabled="starPending" @click="changeStar">
        <Icon v-if="email.isStar" icon="fluent-color:star-16" width="20"/>
        <Icon v-else icon="solar:star-line-duotone" width="18"/>
      </button>
      <button type="button" class="icon-button" v-if="!allMail && hasPerm('email:send')" :aria-label="$t('reply')" :title="$t('reply')" @click="openReply">
        <Icon icon="la:reply" width="21"/>
      </button>
      <button type="button" class="icon-button" v-if="!allMail && hasPerm('email:send')" :aria-label="$t('forward')" :title="$t('forward')" @click="openForward">
        <Icon icon="iconoir:arrow-up-right" width="20"/>
      </button>
    </div>
    <el-scrollbar class="scrollbar">
      <div class="container">
        <div class="email-title">
          {{ email.subject }}
        </div>
        <div class="content">
          <div class="email-info">
            <div>
              <div class="send"><span class="send-source">{{$t('from')}}</span>
                <div class="send-name">
                  <span class="send-name-title">{{ email.name }}</span>
                  <span><{{ email.sendEmail }}></span>
                </div>
              </div>
              <div class="receive"><span class="source">{{$t('recipient')}}</span><span class="receive-email">{{  formateReceive(email.recipient) }}</span></div>
              <div class="date">
                <div>{{ formatDetailDate(email.createTime) }}</div>
              </div>
            </div>
            <el-alert v-if="email.status === 3 || email.status === 8" :closable="false" :title="toMessage(email.message) || $t('bounced')" class="email-msg" type="error" show-icon />
            <el-alert v-if="email.status === 4" :closable="false" :title="$t('complained')" class="email-msg" type="warning" show-icon />
            <el-alert v-if="email.status === 5" :closable="false" :title="$t('delayed')" class="email-msg" type="warning" show-icon />
          </div>
          <el-scrollbar class="htm-scrollbar" :class="email.attList.length === 0 ? 'bottom-distance' : ''">
            <ShadowHtml class="shadow-html" :html="formatImage(email.content)" v-if="email.content" />
            <pre v-else class="email-text" >{{email.text}}</pre>
          </el-scrollbar>
          <div class="att" v-if="email.attList.length > 0">
            <div class="att-title">
              <span>{{$t('attachments')}}</span>
              <span>{{$t('attCount',{total: email.attList.length})}}</span>
            </div>
            <div class="att-box">

              <div class="att-item" v-for="att in email.attList" :key="att.attId">
                <div class="att-icon" @click="showImage(att)">
                  <Icon v-bind="getIconByName(att.filename)" />
                </div>
                <div class="att-name" @click="showImage(att)">
                  {{ att.filename }}
                </div>
                <div class="att-size">{{ formatBytes(att.size) }}</div>
                <div class="opt-icon att-icon">
                  <button v-if="isImage(att.filename)" type="button" class="icon-button" :aria-label="$t('preview') + ': ' + att.filename"
                          :title="$t('preview')" @click="showImage(att)">
                    <Icon icon="hugeicons:view" width="22"/>
                  </button>
                  <a class="icon-button" :href="att.url || cvtR2Url(att.key)" :aria-label="$t('download') + ': ' + att.filename" :title="$t('download')" download>
                    <Icon icon="system-uicons:push-down" width="22" height="22"/>
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </el-scrollbar>
    <el-image-viewer
        v-if="showPreview"
        :url-list="srcList"
        show-progress
        @close="showPreview = false"
    />
  </div>
  <div v-else class="detail-state">
    <el-button @click="handleBack">{{ $t('back') }}</el-button>
    <p role="status">{{ loading ? $t('loadingMessage') : detailError }}</p>
    <el-button v-if="detailError && retryable" @click="retryCount++">{{ $t('retry') }}</el-button>
  </div>
</template>
<script setup>
import ShadowHtml from '@/components/shadow-html/index.vue'
import {computed, reactive, ref, watch} from "vue";
import {useRoute, useRouter} from 'vue-router'
import {ElMessage, ElMessageBox} from 'element-plus'
import {emailDelete, emailRead, emailDetail} from "@/request/email.js";
import {Icon} from "@iconify/vue";
import {useEmailStore} from "@/store/email.js";
import {useAccountStore} from "@/store/account.js";
import {formatDetailDate} from "@/utils/day.js";
import {starAdd, starCancel} from "@/request/star.js";
import {getExtName, formatBytes} from "@/utils/file-utils.js";
import {cvtR2Url,toOssDomain} from "@/utils/convert.js";
import {getIconByName} from "@/utils/icon-utils.js";
import {useSettingStore} from "@/store/setting.js";
import {allEmailDelete} from "@/request/all-email.js";
import {useUiStore} from "@/store/ui.js";
import {useI18n} from "vue-i18n";
import {EmailUnreadEnum} from "@/enums/email-enum.js";
import {hasPerm} from '@/perm/perm.js'

const uiStore = useUiStore();
const settingStore = useSettingStore();
const accountStore = useAccountStore();
const emailStore = useEmailStore();
const router = useRouter()
const route = useRoute()
const allMail = computed(() => route.params.mailbox === 'all-mail')
const mailboxPath = computed(() => `/${route.params.mailbox || 'inbox'}`)
const email = ref(null)
const loading = ref(true)
const detailError = ref('')
const retryable = ref(false)
const retryCount = ref(0)
const starPending = ref(false)
const showPreview = ref(false)
const srcList = reactive([])

const { t } = useI18n()
watch(() => accountStore.currentAccountId, () => {
  if (!allMail.value) router.replace(mailboxPath.value)
})

watch(() => [route.params.emailId, route.params.mailbox, retryCount.value], async ([id, mailbox], _, onCleanup) => {
  email.value = null
  showPreview.value = false
  starPending.value = false
  detailError.value = ''
  if (!id) {
    router.replace(mailboxPath.value)
    return
  }
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  try {
    const message = await emailDetail(id, mailbox === 'all-mail', controller.signal)
    if (controller.signal.aborted) return
    email.value = message
    if (mailbox === 'inbox' && message.unread === EmailUnreadEnum.UNREAD) {
      emailRead([message.emailId]).then(() => {
        message.unread = EmailUnreadEnum.READ
        emailStore.markListRead(message.emailId)
      }).catch(() => {})
    }
  } catch (error) {
    if (controller.signal.aborted) return
    retryable.value = ![401, 403, 404].includes(error?.code)
    detailError.value = error?.code === 404 ? t('mailDetailNotFound') : t('loadFailed')
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })

function openReply() {
  uiStore.writerRef.openReply(email.value)
}

function openForward() {
  uiStore.writerRef.openForward(email.value)
}

function toMessage(message) {
  try { return message ? (JSON.parse(message)?.message || message) : '' }
  catch { return message || '' }
}

function formatImage(content) {
  content = content || '';
  const domain = settingStore.settings.r2Domain;
  return  content.replace(/{{domain}}/g, toOssDomain(domain) + '/');
}

function showImage(att) {
  if (!isImage(att.filename || att.key)) return;
  // 优先使用后端下发的签名地址
  const url = att.url || cvtR2Url(att.key)
  srcList.length = 0
  srcList.push(url)
  showPreview.value = true
}

function isImage(filename) {
  return ['png', 'jpg', 'jpeg', 'bmp', 'gif','jfif'].includes(getExtName(filename))
}

function formateReceive(recipient) {
  try {
    const list = typeof recipient === 'string' ? JSON.parse(recipient) : recipient
    return Array.isArray(list) ? list.map(item => item.address).join(', ') : ''
  } catch { return recipient || '' }
}

function changeStar() {
  const item = email.value
  if (!item || starPending.value) return
  starPending.value = true
  if (item.isStar) {
    item.isStar = 0;
    starCancel(item.emailId).then(() => {
      item.isStar = 0;
      emailStore.cancelStarEmailId = item.emailId
      setTimeout(() => emailStore.cancelStarEmailId = 0)
      emailStore.starScroll?.deleteEmail([item.emailId])
    }).catch((e) => {
      console.error(e)
      item.isStar = 1;
    }).finally(() => { if (email.value === item) starPending.value = false })
  } else {
    item.isStar = 1;
    starAdd(item.emailId).then(() => {
      item.isStar = 1;
      emailStore.addStarEmailId = item.emailId
      setTimeout(() => emailStore.addStarEmailId = 0)
      emailStore.starScroll?.addItem(item)
    }).catch((e) => {
      console.error(e)
      item.isStar = 0;
    }).finally(() => { if (email.value === item) starPending.value = false })
  }
}

const handleBack = () => {
  if (window.history.state?.back?.split('?')[0] === mailboxPath.value) router.back()
  else router.replace(mailboxPath.value)
}

const handleDelete = () => {
  const id = email.value?.emailId
  const remove = allMail.value ? allEmailDelete : emailDelete
  if (!id) return
  ElMessageBox.confirm(t('delEmailConfirm'), {
    confirmButtonText: t('confirm'),
    cancelButtonText: t('cancel'),
    type: 'warning'
  }).then(async () => {
    try {
      if (email.value?.emailId !== id) return
      await remove(id)
      ElMessage({
        message: t('delSuccessMsg'),
        type: 'success',
        plain: true,
      })
      emailStore.deleteIds = [id]
      if (email.value?.emailId === id) handleBack()
    } catch {}
  }).catch(() => {})
}
</script>
<style scoped lang="scss">
.detail-state {
  padding: 1rem;
}
.box {
  height: 100%;
  min-width: 0;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  overflow: hidden;
}

.header-actions {
  padding: 3px 8px;
  display: flex;
  align-items: center;
  gap: 4px;
  box-shadow: var(--header-actions-border);
  font-size: 18px;
  .star {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 21px;
  }
  .icon {
    cursor: pointer;
  }
}


.scrollbar {
  height: 100%;
  min-height: 0;
  width: 100%;
}

.container {
  font-size: 14px;
  padding-left: 20px;
  padding-right: 20px;
  padding-top: 10px;
  @media (max-width: 1023px) {
    padding-left: 15px;
    padding-right: 15px;
  }

  .email-title {
    font-size: 20px;
    font-weight: bold;
    margin-bottom: 10px;
    overflow-wrap: anywhere;
  }

  .htm-scrollbar {
  }

  .content {
    display: flex;
    flex-direction: column;

    .att {
      margin-top: 30px;
      margin-bottom: 30px;
      border: 1px solid var(--light-border-color);
      padding: 14px;
      border-radius: 6px;
      width: fit-content;
      max-width: 100%;
      box-sizing: border-box;
      .att-box {
        width: min(600px, 100%);
        min-width: 0;
        display: grid;
        gap: 12px;
        grid-template-rows: 1fr;
      }

      .att-title {
        margin-bottom: 8px;
        display: flex;
        justify-content: space-between;
        span:first-child {
          font-weight: bold;
        }
      }

      .att-item {
        cursor: pointer;
        div {
          align-self: center;
        }
        background: var(--light-ill);
        padding: 5px 7px;
        border-radius: 4px;
        align-self: start;
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto auto;
        @media (max-width: 480px) {
          grid-template-columns: auto minmax(0, 1fr) auto;
          .att-size { grid-column: 2; font-size: 12px; }
          .opt-icon { grid-column: 3; grid-row: 1 / span 2; padding-left: 0; gap: 0; }
        }
        .att-icon {
          display: grid;
        }

        .att-size {
          color: var(--secondary-text-color);
        }

        .att-name {
          margin-left: 8px;
          margin-right: 8px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          word-break: break-all;
        }

        .att-image {
          width: 60px;
          height: 60px;
          object-fit: contain;
        }

        .opt-icon {
          padding-left: 10px;
          color: var(--secondary-text-color);
          align-items: center;
          display: flex;
          gap: 8px;
          cursor: pointer;
          a {
            color: var(--secondary-text-color);
            align-items: center;
            display: flex;
          }
        }
      }
    }

    .email-info {

      border-bottom: 1px solid var(--light-border-color);
      margin-bottom: 20px;
      padding-bottom: 8px;
      @media (max-width: 1024px) {
        margin-bottom: 15px;
      }
      .date {
        color: var(--regular-text-color);
        margin-bottom: 6px;
      }

      .email-msg {
        max-width: 400px;
        width: fit-content;
        margin-bottom: 15px;
      }

      .send {
        display: flex;
        margin-bottom: 6px;

        .send-name {
          min-width: 0;
          overflow-wrap: anywhere;
          color: var(--regular-text-color);
          display: flex;
          flex-wrap: wrap;
        }

        .send-name-title {
          padding-right: 5px;
        }
      }

      .receive {
        margin-bottom: 6px;
        display: flex;
        .receive-email {
          max-width: 700px;
          word-break: break-word;
        }
        span:nth-child(2) {
          color: var(--regular-text-color);
        }
      }

      .send-source {
        white-space: nowrap;
        font-weight: bold;
        padding-right: 10px;
      }

      .source {
        white-space: nowrap;
        font-weight: bold;
        padding-right: 10px;
      }
    }
  }
}

.email-text {
  font-family: inherit;
  white-space: pre-wrap;
  word-break: break-word;
  margin: 0;
}

.bottom-distance {
  margin-bottom: 30px;
}


</style>
