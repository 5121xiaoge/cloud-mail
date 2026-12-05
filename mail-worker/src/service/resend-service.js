import resendEvents from './resend-event-service';
import { emailConst } from '../const/entity-const';
import BizError from '../error/biz-error';
import cryptoUtils from '../utils/crypto-utils';

const resendService = {

	// 配置 resend_webhook_secret 后校验 Svix 签名，防止伪造投递状态回调
	async verifySignature(c, raw) {

		const secret = c.env.resend_webhook_secret;

		if (!secret) {
			return false;
		}

		const id = c.req.header('svix-id');
		const timestamp = c.req.header('svix-timestamp');
		const signatureHeader = c.req.header('svix-signature');

		if (!id || !timestamp || !signatureHeader) {
			throw new BizError('Invalid webhook signature', 401);
		}

		const now = Math.floor(Date.now() / 1000);

		if (!Number.isFinite(Number(timestamp)) || Math.abs(now - Number(timestamp)) > 300) {
			throw new BizError('Webhook timestamp expired', 401);
		}

		const keyBytes = Uint8Array.from(atob(String(secret).replace(/^whsec_/, '')), ch => ch.charCodeAt(0));
		const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${raw}`));
		const expected = btoa(String.fromCharCode(...new Uint8Array(signature)));

		const valid = signatureHeader.split(' ').some(part => {
			const [version, value] = part.split(',');
			return version === 'v1' && cryptoUtils.safeEqual(value, expected);
		});

		if (!valid) {
			throw new BizError('Invalid webhook signature', 401);
		}
		return true;
	},

	async webhooks(c, body, verified) {
		const id = body?.data?.email_id;
		if (typeof id !== 'string' || !id || id.length > 128) return true;
		const status = emailConst.status;
		const inProgress = [status.SENT, status.DELAYED];
		const params = {
			resendEmailId: id,
			from: inProgress,
			message: null,
		};
		switch (body.type) {
			case 'email.delivered':
				params.status = status.DELIVERED;
				break;
			case 'email.delivery_delayed':
				params.status = status.DELAYED;
				params.from = [status.SENT];
				break;
			case 'email.bounced':
				params.status = status.BOUNCED;
				params.from = [...inProgress, status.DELIVERED];
				params.message = JSON.stringify(body.data.bounce ?? null);
				break;
			case 'email.failed':
				params.status = status.FAILED;
				params.message = body.data.failed?.reason ?? null;
				break;
			case 'email.complained':
				params.status = status.COMPLAINED;
				params.from = [...inProgress, status.DELIVERED, status.BOUNCED, status.FAILED];
				break;
			default:
				return true;
		}
		return resendEvents.record(c, params, verified);
	}
}

export default resendService
