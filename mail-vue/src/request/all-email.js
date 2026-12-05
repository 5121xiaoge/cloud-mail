import http from '@/axios/index.js';

export function allEmailList(params, signal) {
    return http.get('/allEmail/list', {params: {...params}, signal})
}

export function allEmailDelete(emailIds) {
    return http.delete('/allEmail/delete?emailIds=' + emailIds)
}

export function allEmailBatchDelete(params) {
    return http.delete('/allEmail/batchDelete', {params: params} )
}

export function allEmailLatest(cursor) {
    const params = cursor.deliveryId == null ? {emailId: cursor.emailId} : {deliveryId: cursor.deliveryId}
    return http.get('/allEmail/latest', {params, noMsg: true, timeout: 35 * 1000})
}
