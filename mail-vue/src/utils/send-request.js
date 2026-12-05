const pending = new Map()

export async function prepareSendRequest(form, userId) {
    const serialized = JSON.stringify(form)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    const key = `cloud-mail:send:${userId}:${fingerprint}`
    let requestId = pending.get(key)
    try { requestId ||= sessionStorage.getItem(key) } catch {}
    requestId ||= crypto.randomUUID()
    pending.set(key, requestId)
    try { sessionStorage.setItem(key, requestId) } catch {}
    return {
        payload: { ...JSON.parse(serialized), requestId },
        complete() {
            pending.delete(key)
            try { sessionStorage.removeItem(key) } catch {}
        },
    }
}
