import http from '@/axios/index.js';

export function login(email, password, token) {
    return http.post('/login', {email, password, token}, {noMsg: true})
}

export function logout() {
    return http.delete('/logout')
}

export function register(form, options) {
    return http.post('/register', form, options)
}
