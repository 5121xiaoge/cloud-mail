import orm from '../entity/orm';
import email from '../entity/email';
import { emailListColumns, emailBriefColumns, EMAIL_LIST_TEXT_LEN } from '../lib/email-list-columns';
import { attConst, emailConst, isDel, settingConst } from '../const/entity-const';
import { and, desc, eq, gt, inArray, notInArray, lt, count, asc, sql, ne, or, like, lte, gte } from 'drizzle-orm';
import { star } from '../entity/star';
import settingService from './setting-service';
import accountService from './account-service';
import BizError from '../error/biz-error';
import emailUtils from '../utils/email-utils';
import fileUtils from '../utils/file-utils';
import { Resend } from 'resend';
import attService from './att-service';
import { parseHTML } from 'linkedom';
import userService from './user-service';
import roleService from './role-service';
import user from '../entity/user';
import starService from './star-service';
import dayjs from 'dayjs';
import kvConst from '../const/kv-const';
import { t } from '../i18n/i18n'
import domainUtils from '../utils/domain-utils';
import account from "../entity/account";
import { att } from '../entity/att';
import telegramService from './telegram-service';
import { emailDelivery } from '../entity/email-delivery';
import emailDeliveryService from './email-delivery-service';
import paramUtils from '../utils/param-utils';
import webhookService from './webhook-service';
import forwardMime from '../utils/forward-mime';
import verifyUtils from '../utils/verify-utils';
import { notifyMailWsFromContext } from '../websocket/notify';
import proxyService from './proxy-service';
import adminMode from '../security/admin-mode';
import { runSendRequest } from './send-request-service';
import resendEvents from './resend-event-service';

const emailService = {

	async list(c, params, userId) {
		await emailDeliveryService.ensure(c);

		let {
			emailId,
			type,
			accountId,
			size,
			timeSort,
			allReceive,
			full,
			text,
			searchType,
			startDate,
			endDate,
		} = params;

		size = Number(size);
		type = Number(type);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		accountId = Number(accountId);
		allReceive = Number(allReceive);
		full = Number(full);

		if (isNaN(type)) {
			type = 0;
		}

		if (isNaN(accountId)) {
			throw new BizError(t('emptyAccountId'));
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		if (size > 50) {
			size = 50;
		}

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			if (!accountRow || accountRow.userId !== userId) {
				throw new BizError(t('noUserAccount'));
			}
			allReceive = accountRow.allReceive;
		}

		// Capture the cursor before the list so concurrent deliveries can still be polled.
		// 总数和最新游标只有首页（emailId=0）需要，翻页时跳过这两次查询
		let latestEmail = emailId ? null : await orm(c).select({
			emailId: email.emailId,
			deliveryId: emailDelivery.deliveryId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email)
			.leftJoin(account, eq(account.accountId, email.accountId))
			.leftJoin(emailDelivery, eq(emailDelivery.emailId, email.emailId)).where(
				and(
					allReceive ? eq(1,1) : eq(email.accountId, accountId),
					eq(email.userId, userId),
					eq(email.type, type),
					eq(email.isDel, isDel.NORMAL),
					eq(account.isDel, isDel.NORMAL)
				))
			.orderBy(desc(Number(type) === emailConst.type.RECEIVE ? emailDelivery.deliveryId : email.emailId)).limit(1).get();

		const filters = this.emailListFilters({ userId, accountId, type, allReceive, emailId, timeSort,
			text, searchType, startDate, endDate });
		const countFilters = this.emailListFilters({ userId, accountId, type, allReceive, withCursor: false,
			text, searchType, startDate, endDate });
		const columns = full ? emailListColumns : emailBriefColumns;
		const query = orm(c)
			.select({
				...columns,
				deliveryId: emailDelivery.deliveryId,
				starId: star.starId
			})
			.from(email)
			.leftJoin(
				star,
				and(
					eq(star.emailId, email.emailId),
					eq(star.userId, userId)
				)
			)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			).leftJoin(
				emailDelivery,
				eq(emailDelivery.emailId, email.emailId)
			)
			.where(and(...filters));

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const listQuery = query.limit(size).all();

		const totalQuery = emailId ? Promise.resolve(null) : orm(c).select({ total: count() }).from(email)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(and(...countFilters))
			.get();

		let [list, totalRow] = await Promise.all([listQuery, totalQuery]);

		list = list.map(item => ({
			...item,
			isStar: item.starId != null ? 1 : 0
		}));

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		if (!latestEmail && !emailId) {
			latestEmail = {
				emailId: 0,
				deliveryId: 0,
				accountId: accountId,
				userId: userId,
			}
		}

		return { list, total: totalRow ? totalRow.total : null, latestEmail };
	},

	toListText(item) {
		const raw = emailUtils.formatText(item.text) || emailUtils.htmlToText(item.content);
		return raw.replace(/\s+/g, ' ').trim().slice(0, EMAIL_LIST_TEXT_LEN);
	},

	applyListText(list) {
		for (const item of list) {
			item.listText = item.listText || this.toListText(item);
			delete item.text;
			delete item.content;
		}
		return list;
	},

	// 时间范围先通过窄索引筛出 ID，避免逐行读取大字段之后的 create_time。
	createTimeCondition({ startDate, endDate, userId }) {
		if (!startDate && !endDate) return null;
		const parts = [];
		if (userId) parts.push(sql`e.user_id = ${userId}`);
		if (startDate) parts.push(sql`e.create_time >= ${startDate}`);
		if (endDate) parts.push(sql`e.create_time <= ${endDate}`);
		return sql`${email.emailId} IN (SELECT e.email_id FROM email AS e WHERE ${sql.join(parts, sql` AND `)})`;
	},

	// 两个地址分别扫描各自的索引；UNION 去重，避免同时命中时重复计数。
	// 显式指定索引，避免 D1 为 UNION 合并排序而改用表扫描。
	emailAddressCondition(pattern) {
		return sql`${email.emailId} IN (
			SELECT e.email_id FROM email AS e INDEXED BY idx_email_to_email_nocase WHERE e.to_email COLLATE NOCASE LIKE ${pattern}
			UNION
			SELECT e.email_id FROM email AS e INDEXED BY idx_email_send_email_nocase WHERE e.send_email COLLATE NOCASE LIKE ${pattern}
		)`;
	},

	emailListFilters({
		userId,
		accountId,
		type,
		allReceive,
		emailId,
		timeSort,
		withCursor = true,
		text,
		searchType,
		startDate,
		endDate,
	}) {
		const conditions = [
			eq(email.userId, userId),
			eq(email.type, type),
			eq(email.isDel, isDel.NORMAL),
			eq(account.isDel, isDel.NORMAL),
		];
		if (!allReceive) {
			conditions.push(eq(email.accountId, accountId));
		}
		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'content') {
				conditions.push(
					or(
						sql`${email.text} COLLATE NOCASE LIKE ${searchText}`,
						sql`${email.content} COLLATE NOCASE LIKE ${searchText}`,
					)
				);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'recipientAddress') {
				conditions.push(sql`${email.toEmail} COLLATE NOCASE LIKE ${searchText}`);
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate, userId });
		if (timeCond) conditions.push(timeCond);

		return conditions;
	},

	allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, withCursor = true, text, searchType, startDate, endDate }) {
		const conditions = [
			ne(email.status, emailConst.status.SAVING)
		];

		if (type === 'send') {
			conditions.push(eq(email.type, emailConst.type.SEND));
		}

		if (type === 'receive') {
			conditions.push(eq(email.type, emailConst.type.RECEIVE));
		}

		if (type === 'delete') {
			conditions.push(eq(email.isDel, isDel.DELETE));
		}

		if (type === 'noone') {
			conditions.push(eq(email.status, emailConst.status.NOONE));
		}

		if (userEmail) {
			conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${userEmail + '%'}`);
		}

		if (accountEmail) {
			conditions.push(this.emailAddressCondition(accountEmail + '%'));
		}

		if (name) {
			conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${name + '%'}`);
		}

		if (subject) {
			conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${subject + '%'}`);
		}

		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'user') {
				conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${searchText}`);
			}

			if (searchType === 'account') {
				conditions.push(this.emailAddressCondition(searchText));
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate });
		if (timeCond) conditions.push(timeCond);

		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		return conditions;
	},

	async delete(c, params, userId) {
		const emailIdList = paramUtils.ids(params?.emailIds);
		const { syncDelete } = await settingService.query(c);
		// D1 单条语句最多绑定 100 个参数，分批处理
		for (const ids of paramUtils.chunk(emailIdList)) {
			if (syncDelete === settingConst.syncDelete.OPEN) {
				const owned = await orm(c).select({ emailId: email.emailId }).from(email)
					.where(and(eq(email.userId, userId), inArray(email.emailId, ids))).all();
				if (owned.length) await this.deleteByIds(c, owned.map(row => row.emailId));
				continue;
			}
			await orm(c).update(email).set({ isDel: isDel.DELETE }).where(
				and(
					eq(email.userId, userId),
					inArray(email.emailId, ids)))
				.run();
		}
	},

	receive(c, params, cidAttList, r2domain) {
		params.listText = this.toListText({ text: params.text, content: params.content });
		params.content = this.imgReplace(params.content, cidAttList, r2domain)
		return orm(c).insert(email).values({ ...params }).returning().get();
	},

	normalizeAddressList(value) {
		if (value == null || value === '') {
			return [];
		}
		const list = Array.isArray(value) ? value : [value];
		const result = [];
		const seen = new Set();
		for (const item of list) {
			const address = String(item ?? '').trim();
			if (!address) {
				continue;
			}
			if (!verifyUtils.isEmail(address)) {
				throw new BizError(t('notEmail'));
			}
			const key = address.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			result.push(address);
		}
		return result;
	},

	// 发送入口：公共校验、参数准备、渠道选择和结果汇总。
	async send(c, params, userId) {
		if (params?.requestId !== undefined) {
			return runSendRequest(c, userId, params.requestId, attempt => this.sendOnce(c, params, userId, attempt));
		}
		// Older clients expect an array for successful ordinary sends.
		const outcome = await this.sendOnce(c, params, userId);
		if (params.manyType === 'divide' || outcome.recordWarning || outcome.uncertainRecipients.length) return outcome;
		if (outcome.error) throw new BizError(outcome.error);
		return outcome.emails;
	},

	async sendOnce(c, params, userId, attempt) {
		let {
			accountId, //发送账号id
			name, //发件人名字
			sendType, //发件类型
			emailId, //邮件id，如果是回复邮件会带
			receiveEmail, //收件人邮箱
			ccEmail, //抄送
			bccEmail, //密送
			text, //邮件纯文本
			content, //邮件内容
			subject, //邮件标题
			attachments = [] //附件
		} = params;

		receiveEmail = this.normalizeAddressList(receiveEmail);
		if (receiveEmail.length === 0) {
			throw new BizError(t('emptyEmail'));
		}
		if (typeof name === 'string') {
			name = name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
		}
		subject = String(subject ?? '').replace(/[\r\n]+/g, ' ');
		ccEmail = this.normalizeAddressList(ccEmail);
		bccEmail = this.normalizeAddressList(bccEmail);
		const takenAddress = new Set((receiveEmail || []).map(item => String(item).toLowerCase()));
		ccEmail = ccEmail.filter(address => !takenAddress.has(address.toLowerCase()));
		ccEmail.forEach(address => takenAddress.add(address.toLowerCase()));
		bccEmail = bccEmail.filter(address => !takenAddress.has(address.toLowerCase()));

		const { resendTokens, r2Domain, send, domainList } = await settingService.query(c);

		//判断是否关闭发件功能
		if (send === settingConst.send.CLOSE) {
			throw new BizError(t('disabledSend'), 403);
		}

		const userRow = await userService.selectById(c, userId);
		const roleRow = await roleService.selectById(c, userRow.type);

		// 分开发送不带抄送和密送。
		const separate = params.manyType === 'divide';
		if (separate) {
			ccEmail = [];
			bccEmail = [];
		}
		const copyCount = ccEmail.length + bccEmail.length;
		const quotaCount = receiveEmail.length + copyCount;

		//判断接收方是不是全部为站内邮箱
		const allInternal = [...receiveEmail, ...ccEmail, ...bccEmail].every(email => {
			const domain = '@' + emailUtils.getDomain(email);
			return domainList.includes(domain);
		});

		if (!adminMode.isAdmin(c, userRow.email)) {

			//发件被禁用
			if (roleRow.sendType === 'ban') {
				throw new BizError(t('bannedSend'), 403);
			}

			//发件被禁用
			if (roleRow.sendType === 'internal' && !allInternal) {
				throw new BizError(t('onlyInternalSend'), 403);
			}

		}

		//如果不是管理员，权限设置了发送次数
		if (!adminMode.isAdmin(c, userRow.email) && roleRow.sendCount) {

			if (userRow.sendCount >= roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLimit'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLimit'), 403);
			}

			if (userRow.sendCount + quotaCount > roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLack'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLack'), 403);
			}

		}

		const accountRow = await accountService.selectById(c, accountId);

		if (!accountRow) {
			throw new BizError(t('senderAccountNotExist'));
		}

		if (accountRow.userId !== userId) {
			throw new BizError(t('sendEmailNotCurUser'));
		}

		if (!adminMode.isAdmin(c, userRow.email)) {
			//用户没有这个域名的使用权限
			if(!roleService.hasAvailDomainPerm(roleRow.availDomain, accountRow.email)) {
				throw new BizError(t('noDomainPermSend'),403)
			}

		}

		const domain = emailUtils.getDomain(accountRow.email);
		const resendToken = resendTokens[domain];
		const useCloudflareEmail = !!c.env.email;

		//如果接收方存在站外邮箱，又没有发信服务
		if (!useCloudflareEmail && !resendToken && !allInternal) {
			throw new BizError(t('noSendProvider'));
		}

		//没有发件人名字自动截取
		if (!name) {
			name = emailUtils.getName(accountRow.email);
		}

		let emailRow = {
			messageId: null
		};

		//如果是回复邮件
		if (sendType === 'reply') {

			emailRow = await this.selectById(c, emailId);

			if (!emailRow || emailRow.userId !== userId) {
				throw new BizError(t('notExistEmailReply'));
			}

		}

		// 还原代理图片；引用已有附件时按当前发件用户校验归属。
		content = proxyService.restoreHtml(content);
		const { imageDataList, html } = await attService.toImageUrlHtml(c, content, userId);

		const sendParams = {
			name,
			accountEmail: accountRow.email,
			receiveEmail,
			ccEmail,
			bccEmail,
			subject,
			text,
			html,
			attachments: [...imageDataList, ...attachments],
			sendType,
			messageId: emailRow.messageId
		};

		if (imageDataList.length > 10) {
			throw new BizError(t('imageAttLimit'));
		}
		if (attachments.length > 10) {
			throw new BizError(t('attLimit'));
		}

		// 站内投递每个收件人都要单独写库，同样限制数量，避免超出 D1 单次调用的查询上限
		if (allInternal && quotaCount > 50) {
			throw new BizError(t('recipientLimit'));
		}

		if (!allInternal) {
			const perMessageCount = (separate ? 1 : receiveEmail.length) + copyCount;
			if (perMessageCount > 50) {
				throw new BizError(t('recipientLimit'));
			}
		}
		if (!allInternal && !useCloudflareEmail && separate) {
			if (receiveEmail.length > 100) throw new BizError(t('resendRecipientLimit'), 400);
			if (sendParams.attachments.length) throw new BizError(t('resendSeparateAttachments'), 400);
		}

		// sendParams 用于渠道请求，saveParams 保留保存记录所需的账号、权限和附件数据。
		const context = {
			separate, allInternal, useCloudflareEmail, resendToken, sendParams,
			saveParams: {
				accountId, userId, name, subject, text, html,
				sendEmail: accountRow.email,
				ccEmail, bccEmail,
				messageId: emailRow.messageId,
				sendType, roleRow, r2Domain,
				imageDataList, attachments
			}
		};

		// 原子预占发送额度，防止并发请求同时通过上面的额度检查；未实际发出的部分在最后退回
		const quotaLimited = !adminMode.isAdmin(c, userRow.email) && !!roleRow.sendCount && roleRow.sendType !== 'internal';
		// 完成校验后，在任何写入额度或调用投递渠道前持久化提交状态。
		await attempt?.begin();
		if (quotaLimited && !await userService.reserveSendCount(c, userId, quotaCount, roleRow.sendCount)) {
			await attempt?.cancelBeforeSending();
			throw new BizError(t(roleRow.sendType === 'day' ? 'daySendLack' : 'totalSendLack'), 403);
		}
		context.saveParams.quotaReserved = quotaLimited;

		// 全部站内收件人走本地投递；存在站外收件人时优先 CF，其次 Resend。
		let deliveries;
		if (allInternal) {
			deliveries = this.sendInternal(c, context);
		} else if (useCloudflareEmail) {
			deliveries = this.sendCloudflare(c, context);
		} else {
			deliveries = this.sendResend(c, context);
		}

		const emailResults = [];
		const acceptedRecipients = new Set();
		const uncertainRecipients = [];
		let usedQuota = 0;
		let confirmedCount = 0;
		let recordWarning = false;
		let sendError = '';

		// 渠道每完成一组发送并保存记录后返回结果，后续发送失败仍保留已完成部分。
		try {
			for await (const delivery of deliveries) {
				emailResults.push(...(delivery.emails || []));
				for (const address of delivery.accepted || []) acceptedRecipients.add(address);
				uncertainRecipients.push(...(delivery.uncertain || []));
				usedQuota += delivery.usedQuota || 0;
				if (delivery.accepted) confirmedCount += delivery.usedQuota;
				recordWarning ||= !!delivery.recordWarning;
				if (delivery.error) {
					sendError = delivery.error;
					break;
				}
			}
		} finally {
			if (quotaLimited && quotaCount > usedQuota) {
				try {
					await userService.incrUserSendCount(c, usedQuota - quotaCount, userId);
				} catch {
					recordWarning = true;
				}
			}
		}

		if (confirmedCount) {
			const task = this.recordSendStatistics(c, confirmedCount).catch(() => console.warn('Could not update daily send statistics'));
			try { c.executionCtx?.waitUntil(task); } catch {}
		}
		return {
			emails: emailResults,
			acceptedCount: acceptedRecipients.size,
			failedRecipients: sendParams.receiveEmail.filter(address => !acceptedRecipients.has(address) && !uncertainRecipients.includes(address)),
			uncertainRecipients,
			recordWarning,
			error: sendError
		};
	},

	async recordSendStatistics(c, count) {
		const key = kvConst.SEND_DAY_COUNT + dayjs().format('YYYY-MM-DD');
		const total = Number(await c.env.kv.get(key)) || 0;
		await c.env.kv.put(key, JSON.stringify(total + count), { expirationTtl: 86400 });
	},

	quotaFor(params, recipients) {
		return recipients.length + params.ccEmail.length + params.bccEmail.length;
	},

	async recordAccepted(c, saveParams, receiveEmail, providerId) {
		const result = { accepted: receiveEmail, usedQuota: this.quotaFor(saveParams, receiveEmail) };
		try {
			const email = await this.saveSentEmail(c, { ...saveParams, receiveEmail, providerId });
			return { ...result, emails: [email] };
		} catch {
			console.error('Provider accepted message; saving local sent record failed');
			return { ...result, recordWarning: true };
		}
	},

	// 站内发送：普通发送共用一条发件记录，分开发送则每人一条，再写入站内收件箱。
	async *sendInternal(c, { separate, sendParams, saveParams }) {
		const recipientGroups = separate
			? sendParams.receiveEmail.map(address => [address])
			: [sendParams.receiveEmail];
		for (const receiveEmail of recipientGroups) {
			let emailResult;
			let rows;
			try {
				emailResult = await this.saveSentEmail(c, { ...saveParams, receiveEmail, includeEmbedded: true });
				const inboxAddresses = [...receiveEmail, ...sendParams.ccEmail, ...sendParams.bccEmail];
				rows = await this.HandleOnSiteEmail(c, inboxAddresses, emailResult, emailResult.attList);
			} catch {
				yield { uncertain: receiveEmail, usedQuota: this.quotaFor(saveParams, receiveEmail), error: t('sendOutcomeUnknown') };
				return;
			}
			const task = this.forwardOnSiteEmail(c, rows, { sendParams: { ...sendParams, receiveEmail } })
				.catch(() => console.error('Forwarding failed after local delivery'));
			try { c.executionCtx?.waitUntil(task); } catch {}
			emailResult.attList = emailResult.attList.filter(row => row.type === attConst.type.ATT);
			yield { emails: [emailResult], accepted: receiveEmail, usedQuota: this.quotaFor(saveParams, receiveEmail) };
		}
	},

	// CF 发送：普通发送一次提交所有收件人，分开发送逐人调用并保存结果。
	async *sendCloudflare(c, { separate, sendParams, saveParams }) {
		const recipientGroups = separate
			? sendParams.receiveEmail.map(address => [address])
			: [sendParams.receiveEmail];
		for (const receiveEmail of recipientGroups) {
			let result;
			try {
				result = await this.sendByCloudflareEmail(c, { ...sendParams, receiveEmail });
			} catch {
				yield { uncertain: receiveEmail, usedQuota: this.quotaFor(saveParams, receiveEmail), error: t('sendOutcomeUnknown') };
				return;
			}
			yield await this.recordAccepted(c, saveParams, receiveEmail, result?.data?.id);
		}
	},

	// Resend 分开发送一次最多提交 100 封独立邮件，普通发送仍调用单封接口。
	async *sendResend(c, { separate, resendToken, sendParams, saveParams }) {
		const uncertain = { uncertain: sendParams.receiveEmail, usedQuota: this.quotaFor(saveParams, sendParams.receiveEmail), error: t('sendOutcomeUnknown') };
		let result;
		try {
			result = separate
				? await this.sendBatchByResend(resendToken, sendParams)
				: await this.sendByResend(resendToken, sendParams);
		} catch {
			yield uncertain;
			return;
		}
		if (result?.error) {
			const status = Number(result.error.statusCode);
			// A definite provider rejection may be retried; transport and server errors are ambiguous.
			yield status >= 400 && status < 500 && status !== 408 && status !== 409
				? { error: result.error.message || t('sendProviderRejected') } : uncertain;
			return;
		}
		const batch = result?.data?.data;
		if (separate
			? !Array.isArray(batch) || batch.length !== sendParams.receiveEmail.length || batch.some(item => !item?.id)
			: !result?.data?.id) {
			yield uncertain;
			return;
		}
		// 严格校验模式下，批量返回的邮件 ID 按提交顺序对应各收件人。
		const items = separate
			? sendParams.receiveEmail.map((address, index) => ({
				receiveEmail: [address], id: batch[index].id
			}))
			: [{ receiveEmail: sendParams.receiveEmail, id: result.data?.id }];
		for (const item of items) {
			yield await this.recordAccepted(c, { ...saveParams, resend: true }, item.receiveEmail, item.id);
		}
	},

	// 三个渠道共用的发件记录保存：恢复正文图片 URL、保存附件并更新发送计数。
	async saveSentEmail(c, params) {
		const {
			accountId, userId, name, subject, text, html, sendEmail, receiveEmail,
			ccEmail = [], bccEmail = [],
			providerId, messageId, sendType,
			roleRow, r2Domain, attachments
		} = params;
		const imageDataList = params.imageDataList.map(item => ({
			...item, contentId: `<${item.contentId.replace(/^<|>$/g, '')}>`
		}));
		const emailData = {
			sendEmail, name, subject, text, accountId, userId,
			content: this.imgReplace(html, imageDataList, r2Domain),
			listText: this.toListText({ text, content: html }),
			status: emailConst.status.SENT,
			type: emailConst.type.SEND,
			resendEmailId: providerId,
			recipient: JSON.stringify(receiveEmail.map(address => ({ address, name: '' }))),
			cc: JSON.stringify(ccEmail.map(address => ({ address, name: '' }))),
			bcc: JSON.stringify(bccEmail.map(address => ({ address, name: '' })))
		};
		if (sendType === 'reply') {
			emailData.inReplyTo = messageId;
			emailData.relation = messageId;
		}
		if (params.resend && providerId) {
			Object.assign(emailData, await resendEvents.sentFields(c, providerId));
		}
		const deliveredCount = receiveEmail.length + ccEmail.length + bccEmail.length;
		if (!params.quotaReserved && roleRow.sendCount && roleRow.sendType !== 'internal') {
			await userService.incrUserSendCount(c, deliveredCount, userId);
		}

		const emailResult = await orm(c).insert(email).values(emailData).returning().get();
		emailResult.deliveredCount = deliveredCount;

		if (imageDataList.length > 0) {
			await attService.saveArticleAtt(c, imageDataList, userId, accountId, emailResult.emailId);
		}

		if (attachments?.length > 0) {
			await attService.saveSendAtt(c, attachments, userId, accountId, emailResult.emailId);
		}

		const attList = await attService.selectByEmailIds(c, [emailResult.emailId], params.includeEmbedded);
		emailResult.attList = attList;

		return emailResult;
	},

	// 附件已在 Resend 处理器中校验，批量接口为每位收件人构造独立邮件。
	async sendBatchByResend(resendToken, params) {
		const resend = new Resend(resendToken);
		const sendForm = {
			from: `${params.name} <${params.accountEmail}>`,
			subject: params.subject,
			text: params.text,
			html: params.html
		};
		if (params.sendType === 'reply' && params.messageId) {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}
		return resend.batch.send(params.receiveEmail.map(address => ({
			...sendForm,
			to: [address],
			...(params.ccEmail.length > 0 ? { cc: params.ccEmail } : {}),
			...(params.bccEmail.length > 0 ? { bcc: params.bccEmail } : {})
		})), { batchValidation: 'strict' });
	},

	async sendByCloudflareEmail(c, params) {
		const sendForm = {
			from: { email: params.accountEmail, name: params.name },
			to: [...params.receiveEmail],
			subject: params.subject
		};

		if (params.ccEmail.length > 0) {
			sendForm.cc = [...params.ccEmail];
		}

		if (params.bccEmail.length > 0) {
			sendForm.bcc = [...params.bccEmail];
		}

		if (params.text) {
			sendForm.text = params.text;
		}

		if (params.html) {
			sendForm.html = params.html;
		}

		const attachments = await this.toCloudflareAttachments(params.attachments);
		if (attachments.length > 0) {
			sendForm.attachments = attachments;
		}

		if (params.sendType === 'reply' && params.messageId) {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}

		const result = await c.env.email.send(sendForm);

		return {
			data: {
				id: result.messageId
			}
		};
	},

	async sendByResend(resendToken, params) {
		const resend = new Resend(resendToken);

		const sendForm = {
			from: `${params.name} <${params.accountEmail}>`,
			to: [...params.receiveEmail],
			subject: params.subject,
			text: params.text,
			html: params.html,
			attachments: await this.toResendAttachments(params.attachments)
		};

		if (params.ccEmail.length > 0) {
			sendForm.cc = [...params.ccEmail];
		}

		if (params.bccEmail.length > 0) {
			sendForm.bcc = [...params.bccEmail];
		}

		if (params.sendType === 'reply') {
			sendForm.headers = {
				'in-reply-to': params.messageId,
				'references': params.messageId
			};
		}

		return await resend.emails.send(sendForm);
	},

	async toCloudflareAttachments(attachments) {
		const arrayBufferAttachments = await this.toArrayBufferAttachments(attachments);

		return arrayBufferAttachments.map(attachment => {
			const item = {
				content: attachment.content,
				filename: attachment.filename,
				type: attachment.mimeType || attachment.contentType || attachment.type || 'application/octet-stream',
				disposition: attachment.contentId ? 'inline' : 'attachment'
			};

			if (attachment.contentId) {
				item.contentId = attachment.contentId.replace(/^<|>$/g, '');
			}

			return item;
		});
	},

	async toResendAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentBase64(attachment);
			if (!content) {
				continue;
			}

			result.push({
				...attachment,
				content,
				contentType: attachment.contentType || attachment.mimeType || attachment.type || 'application/octet-stream'
			});
		}

		return result;
	},

	async toArrayBufferAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentArrayBuffer(attachment);
			if (!content) {
				continue;
			}

			result.push({ ...attachment, content });
		}

		return result;
	},

	async toAttachmentBase64(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return content.replace(/\s+/g, '');
		}

		const arrayBuffer = await this.toAttachmentArrayBuffer(attachment);
		if (!arrayBuffer) {
			return null;
		}

		const bytes = new Uint8Array(arrayBuffer);
		let binary = '';

		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}

		return btoa(binary);
	},

	async toAttachmentArrayBuffer(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (content instanceof ArrayBuffer) {
			return content;
		}

		if (content instanceof Uint8Array) {
			return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return fileUtils.base64ToUint8Array(content.replace(/\s+/g, '')).buffer;
		}

		return content;
	},

	//处理站内邮件发送
	async HandleOnSiteEmail(c, receiveEmail, sendEmailData, attList) {

		const { noRecipient  } = await settingService.query(c);

		//查询所有收件人账号信息
		let accountList = await orm(c).select().from(account).where(
			or(...receiveEmail.map(address => sql`${account.email} COLLATE NOCASE = ${address}`))
		).all();
		const baseEmails = [...new Set(receiveEmail.filter(address => address.includes('+') &&
			!accountList.some(row => row.email.toLowerCase() === address.toLowerCase()))
			.map(address => emailUtils.getBaseEmail(address)))].filter(Boolean);
		const needed = baseEmails.filter(address => !accountList.some(row => row.email.toLowerCase() === address.toLowerCase()));
		const baseAccounts = needed.length ? await orm(c).select().from(account)
			.where(or(...needed.map(address => sql`${account.email} COLLATE NOCASE = ${address}`))).all() : [];
		const allAccounts = [...accountList, ...baseAccounts];

		//查询所有收件人权限身份
		const userIds = allAccounts.map(accountRow => accountRow.userId);
		let roleList = await roleService.selectByUserIds(c, userIds);

		//封装数据库准备保存到数据库
		const emailDataList = [];

		for (const email of receiveEmail) {

			//把发件人邮件改成收件
			const emailValues = {...sendEmailData}
			emailValues.bcc = '[]';
			emailValues.status = emailConst.status.RECEIVE;
			emailValues.type = emailConst.type.RECEIVE;
			emailValues.toEmail = email;
			emailValues.toName = emailUtils.getName(email);
			emailValues.emailId = null;

			const baseEmail = email.includes('+') ? emailUtils.getBaseEmail(email) : email;
			const accountRow = allAccounts.find(row => row.email.toLowerCase() === email.toLowerCase()) ||
				allAccounts.find(row => row.email.toLowerCase() === baseEmail.toLowerCase());

			//如果收件人存在就把邮件信息改成收件人的
			if (accountRow) {

				//设置给收件人保存
				emailValues.userId = accountRow.userId;
				emailValues.accountId = accountRow.accountId;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.RECEIVE;

				const roleRow = roleList.find(roleRow => roleRow.userId === accountRow.userId);

				let { banEmail, availDomain } = roleRow;

				//如果收件人没有这个域名的使用权限和有邮件拦截，就把邮件改为拒收状态
				if (!adminMode.isAdmin(c, email)) {

					if (!roleService.hasAvailDomainPerm(availDomain, email)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is not authorized to use this domain.`;
					} else if(roleService.isBanEmail(banEmail, sendEmailData.sendEmail)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is disabled from receiving emails.`;
					}

				}

				emailDataList.push(emailValues);

			} else {

				//设置无收件人邮件信息
				emailValues.userId = 0;
				emailValues.accountId = 0;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.NOONE;

				//如果无人收件关闭改为拒收
				if (noRecipient === settingConst.noRecipient.CLOSE) {
					emailValues.status = emailConst.status.BOUNCED;
					emailValues.message = `Recipient not found: <${email}>`;
				}

				emailDataList.push(emailValues);

			}

		}

		//保存邮件
		const receiveEmailList = emailDataList.filter(emailRow => emailRow.status === emailConst.status.RECEIVE || emailRow.status === emailConst.status.NOONE);
		const emailRowList = [];

		for (const emailData of receiveEmailList) {
			emailData.isDel = isDel.DELETE;
			const status = emailData.status;
			emailData.status = emailConst.status.SAVING;

			const emailRow = await orm(c).insert(email).values(emailData).returning().get();
			emailRowList.push(emailRow);

			//设置附件保存
			for (const attRow of attList) {
				const attValues = {...attRow};
				attValues.emailId = emailRow.emailId;
				attValues.accountId = emailRow.accountId;
				attValues.userId = emailRow.userId;
				attValues.attId = null;
				await orm(c).insert(att).values(attValues).run();
			}
			await this.completeReceive(c, status, emailRow.emailId);
			notifyMailWsFromContext(c, emailRow);

		}

		const bouncedEmail = emailDataList.find(emailRow => emailRow.status === emailConst.status.BOUNCED);


		let status = emailConst.status.DELIVERED;
		let message = ''
		//如果有拒收邮件，就把发件人的邮件改成拒收
		if (bouncedEmail) {
			const messageJson = { message: bouncedEmail.message };
			message = JSON.stringify(messageJson);
			status = emailConst.status.BOUNCED;
		}

		await orm(c).update(email).set({ status, message: message }).where(eq(email.emailId, sendEmailData.emailId)).run();
		Object.assign(sendEmailData, { status, message });

		return emailRowList;
	},

	// 规则转发：只按所属用户登录邮箱匹配，名单仍存在 rule_email。
	matchForwardRule({ ruleEmail, userEmail }) {
		const users = String(ruleEmail || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
		return !!(userEmail && users.includes(String(userEmail).toLowerCase()));
	},

	//站内邮件不经过 email 事件，在这里按转发规则推送
	async forwardOnSiteEmail(c, emailRowList, { sendParams }) {

		const { tgBotStatus, tgChatId, forwardStatus, forwardEmail, webhookStatus, webhookUrl, webhookRetry, webhookSecret, ruleEmail, ruleType } = await settingService.query(c);

		if (ruleType === settingConst.ruleType.RULE) {
			const userIds = [...new Set(emailRowList.map(row => row.userId).filter(Boolean))];
			const userRows = userIds.length
				? await orm(c).select({ userId: user.userId, email: user.email }).from(user).where(inArray(user.userId, userIds)).all()
				: [];
			const userEmailById = Object.fromEntries(userRows.map(row => [row.userId, row.email]));
			emailRowList = emailRowList.filter(emailRow => this.matchForwardRule({
				ruleEmail,
				userEmail: userEmailById[emailRow.userId]
			}));
		}

		for (const emailRow of emailRowList) {

			//转发到TG
			if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
				await telegramService.sendEmailToBot(c, emailRow);
			}

			//转发到 Webhook
			if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
				await webhookService.sendEmail(c, emailRow, webhookUrl, webhookRetry, webhookSecret);
			}

		}

		//转发到其他邮箱。发件人用站内实际发件人，信头收件人保留原收件人，信封送到已验证地址。
		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail && emailRowList.length > 0 && !c.env.forward) {
			console.warn('站内邮件转发已跳过：wrangler.toml 未配置名为 forward 的 send_email 绑定');
		}

		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail && emailRowList.length > 0 && c.env.forward) {

			const addresses = forwardEmail.split(',').map(address => address.trim()).filter(Boolean);
			const params = {
				...sendParams,
				attachments: await this.toCloudflareAttachments(sendParams.attachments || []),
				receiveEmail: emailRowList.map(row => ({ address: row.toEmail, name: row.toName || '' })).filter(item => item.address)
			};

			await Promise.all(addresses.map(async address => {

				try {
					const result = await forwardMime.send(c.env.forward, params, address);
					if (result?.error) {
						console.error(`转发邮箱 ${address} 失败：`, result.error);
					}
				} catch (e) {
					console.error(`转发邮箱 ${address} 失败：`, e);
				}

			}));

		}

	},

	imgReplace(content, cidAttList, r2domain) {

		if (!content) {
			return ''
		}

		const { document } = parseHTML(content);

		const images = Array.from(document.querySelectorAll('img'));

		const useAtts = []

		for (const img of images) {

			const src = img.getAttribute('src');
			if (src && src.startsWith('cid:') && cidAttList) {

				const cid = src.replace(/^cid:/, '');
				const attCidIndex = cidAttList.findIndex(cidAtt => cidAtt.contentId.replace(/^<|>$/g, '') === cid);

				if (attCidIndex > -1) {
					const cidAtt = cidAttList[attCidIndex];
					img.setAttribute('src', '{{domain}}' + cidAtt.key);
					useAtts.push(cidAtt)
				}

			}

			r2domain = domainUtils.toOssDomain(r2domain)

			if (src && src.startsWith(r2domain + '/')) {
				img.setAttribute('src', src.replace(r2domain + '/', '{{domain}}'));
			}

		}

		useAtts.forEach(att => {
			att.type = attConst.type.EMBED
		})

		return document.toString();
	},

	selectById(c, emailId) {
		return orm(c).select().from(email).where(
			and(eq(email.emailId, emailId),
				eq(email.isDel, isDel.NORMAL)))
			.get();
	},

	async latest(c, params, userId) {
		await emailDeliveryService.ensure(c);
		let { emailId, deliveryId, accountId, allReceive } = params;
		const brief = Number(params.full) === 0;
		allReceive = Number(allReceive);
		const hasDeliveryCursor = deliveryId !== undefined && Number.isSafeInteger(Number(deliveryId)) && Number(deliveryId) >= 0;

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			if (!accountRow || accountRow.userId !== userId) {
				throw new BizError(t('noUserAccount'));
			}
			allReceive = accountRow.allReceive;
		}

		const list = await orm(c).select({ ...(brief ? emailBriefColumns : emailListColumns), deliveryId: emailDelivery.deliveryId }).from(email)
			.leftJoin(emailDelivery, eq(emailDelivery.emailId, email.emailId))
			.leftJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(
				and(
					hasDeliveryCursor ? gt(emailDelivery.deliveryId, Number(deliveryId)) : gt(email.emailId, emailId),
					eq(email.userId, userId),
					eq(email.isDel, isDel.NORMAL),
					eq(account.isDel, isDel.NORMAL),
					allReceive ? undefined : eq(email.accountId, accountId),
					eq(email.type, emailConst.type.RECEIVE),
					ne(email.status, emailConst.status.SAVING)
				))
			.orderBy(asc(hasDeliveryCursor ? emailDelivery.deliveryId : email.emailId))
			.limit(20);

		if (brief) this.applyListText(list);
		else {
			await this.emailAddAtt(c, list);
			for (const item of list) item.listText ||= this.toListText(item);
		}
		return list;
	},

	async physicsDelete(c, params) {
		const emailIds = paramUtils.ids(params?.emailIds);
		await this.deleteByIds(c, emailIds);
	},

	// 物理删除邮件及其附件、星标，分批执行
	async deleteByIds(c, emailIds) {
		for (const ids of paramUtils.chunk(emailIds)) {
			await attService.removeByEmailIds(c, ids);
			await starService.removeByEmailIds(c, ids);
			await orm(c).delete(email).where(inArray(email.emailId, ids)).run();
		}
	},

	async physicsDeleteUserIds(c, userIds) {
		for (const ids of paramUtils.chunk(userIds)) {
			await attService.removeByUserIds(c, ids);
			await starService.removeByUserIds(c, ids);
			await orm(c).delete(email).where(inArray(email.userId, ids)).run();
		}
	},

	async selectUserEmailCountList(c, userIds, type, del = isDel.NORMAL) {
		const result = await orm(c)
			.select({
				userId: email.userId,
				count: count(email.emailId)
			})
			.from(email)
			.where(and(
				inArray(email.userId, userIds),
				eq(email.type, type),
				eq(email.isDel, del),
				ne(email.status, emailConst.status.SAVING),
			))
			.groupBy(email.userId);
		return result;
	},

	async allList(c, params) {
		await emailDeliveryService.ensure(c);

		let { emailId, size, name, subject, accountEmail, userEmail, type, timeSort, full, text, searchType, startDate, endDate } = params;

		size = Number(size);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		full = Number(full);

		if (type === undefined) {
			type = 'receive';
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (size > 50) {
			size = 50;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		const filters = this.allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate });
		const countFilters = this.allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate, withCursor: false });
		const searchUser = Boolean(text?.trim() && searchType === 'user');
		const columns = full ? emailListColumns : emailBriefColumns;

		const listWhere = and(...filters);
		const countWhere = and(...countFilters);
		const query = orm(c).select({ ...columns, userEmail: user.email })
			.from(email)
			.leftJoin(user, eq(email.userId, user.userId));
		if (listWhere) query.where(listWhere);

		// count 不搜用户时无需 join user
		const queryCount = userEmail || searchUser
			? orm(c).select({ total: count() })
				.from(email)
				.leftJoin(user, eq(email.userId, user.userId))
			: orm(c).select({ total: count() })
				.from(email);
		if (countWhere) queryCount.where(countWhere);

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		// 先读取投递水位，再查列表；两者之间到达的邮件仍可补拉。
		const useDeliveryCursor = Number(params.deliveryCursor) === 1;
		const latestEmail = emailId ? null : await orm(c).select({
			emailId: email.emailId,
			...(useDeliveryCursor ? { deliveryId: emailDelivery.deliveryId } : {}),
			accountId: email.accountId,
			userId: email.userId,
		}).from(email)
			.innerJoin(emailDelivery, eq(emailDelivery.emailId, email.emailId))
			.where(and(eq(email.type, emailConst.type.RECEIVE), ne(email.status, emailConst.status.SAVING)))
			.orderBy(desc(useDeliveryCursor ? emailDelivery.deliveryId : email.emailId)).limit(1).get();

		const [list, totalRow] = await Promise.all([
			query.limit(size).all(),
			emailId ? null : queryCount.get(),
		]);

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		const cursor = latestEmail ?? (emailId ? null : {
				emailId: 0,
				...(useDeliveryCursor ? { deliveryId: 0 } : {}),
				accountId: 0,
				userId: 0,
		});

		return { list, total: totalRow ? totalRow.total : null, latestEmail: cursor };
	},

	async allEmailLatest(c, params) {
		await emailDeliveryService.ensure(c);
		const { emailId, deliveryId } = params;
		const cursor = Number(deliveryId ?? emailId ?? 0);
		if (!Number.isSafeInteger(cursor) || cursor < 0) throw new BizError(t('paramError'), 400);
		const brief = deliveryId !== undefined;
		const column = brief ? emailDelivery.deliveryId : email.emailId;
		const list = await orm(c).select({
			...(brief ? { ...emailBriefColumns, deliveryId: emailDelivery.deliveryId } : emailListColumns),
			userEmail: user.email,
		}).from(email)
			.innerJoin(emailDelivery, eq(emailDelivery.emailId, email.emailId))
			.leftJoin(user, eq(email.userId, user.userId))
			.where(
				and(
					gt(column, cursor),
					eq(email.type, emailConst.type.RECEIVE),
					ne(email.status, emailConst.status.SAVING)
				))
			.orderBy(asc(column))
			.limit(50);
		if (brief) this.applyListText(list);
		else {
			await this.emailAddAtt(c, list);
			for (const item of list) item.listText ||= this.toListText(item);
		}
		return list;
	},

	async detail(c, params, userId) {
		const emailId = paramUtils.id(params?.emailId);
		const conditions = [eq(email.emailId, emailId), ne(email.status, emailConst.status.SAVING)];
		if (userId !== undefined) {
			conditions.push(eq(email.userId, userId), eq(email.isDel, isDel.NORMAL));
		}
		const query = orm(c).select({
			...emailListColumns,
			...(userId === undefined ? {} : { starId: star.starId })
		}).from(email);
		if (userId !== undefined) {
			query.leftJoin(star, and(eq(star.emailId, email.emailId), eq(star.userId, userId)));
		}
		const row = await query.where(and(...conditions)).get();
		if (!row) throw new BizError(t('mailDetailNotFound'), 404);
		row.isStar = row.starId == null ? 0 : 1;
		await this.emailAddAtt(c, [row]);
		return row;
	},

	async emailAddAtt(c, list) {

		const emailIds = list.map(item => item.emailId);

		if (emailIds.length > 0) {

			const attachments = await attService.selectByEmailIds(c, emailIds, true);
			const attList = await attService.withUrls(c, attachments.filter(row => row.type === attConst.type.ATT));

			list.forEach(emailRow => {
				const atts = attList.filter(attRow => attRow.emailId === emailRow.emailId);
				emailRow.attList = atts;
			});
			await attService.signMessageContents(c, list, { attachments });
		}

		// 完整邮件查询：给附件后，把正文外链图改成 /proxy?url=。
		await proxyService.rewriteList(c, list);
	},

	async restoreByUserId(c, userId) {
		await orm(c).update(email).set({ isDel: isDel.NORMAL }).where(eq(email.userId, userId)).run();
	},

	async completeReceive(c, status, emailId) {
		await emailDeliveryService.complete(c, emailId, status);
		return this.selectById(c, emailId);
	},

	async completeReceiveAll(c) {
		await emailDeliveryService.ensure(c);
		await c.env.db.prepare(`UPDATE email AS e SET is_del = 0,
			status = CASE WHEN EXISTS (SELECT 1 FROM account WHERE account_id = e.account_id) THEN ${emailConst.status.RECEIVE} ELSE ${emailConst.status.NOONE} END
			WHERE status = ${emailConst.status.SAVING} AND EXISTS (SELECT 1 FROM email_delivery WHERE email_id = e.email_id)`).run();

		// 收件中途失败、超过 1 天仍处于保存中的邮件不会再完成，清理掉避免数据和附件堆积
		const stale = await c.env.db.prepare(`SELECT email_id FROM email WHERE status = ${emailConst.status.SAVING}
			AND create_time != '' AND create_time < datetime('now', '-1 day') LIMIT 500`).all();
		const staleIds = (stale.results || []).map(row => row.email_id);
		if (staleIds.length > 0) {
			await this.deleteByIds(c, staleIds);
		}
	},

	async autoClean(c) {
		const { autoCleanDays, autoCleanExclude } = await settingService.query(c);
		const days = Number(autoCleanDays);
		if (!Number.isSafeInteger(days) || days <= 0) return;
		const cutoff = dayjs().subtract(days, 'day').format('YYYY-MM-DD HH:mm:ss');
		const excludeEmails = String(autoCleanExclude || '').split(/[,，]/).map(item => item.trim()).filter(Boolean);
		const excludeUserIds = excludeEmails.length ? (await orm(c).select({ userId: user.userId }).from(user)
			.where(sql`${user.email} COLLATE NOCASE IN (${sql.join(excludeEmails.map(address => sql`${address}`), sql`, `)})`)
			.all()).map(row => row.userId) : [];
		while (true) {
			const conditions = [lt(email.createTime, cutoff), ne(email.status, emailConst.status.SAVING)];
			if (excludeUserIds.length) conditions.push(notInArray(email.userId, excludeUserIds));
			const rows = await orm(c).select({ emailId: email.emailId }).from(email).where(and(...conditions)).limit(95).all();
			if (!rows.length) return;
			await this.physicsDelete(c, { emailIds: rows.map(row => row.emailId).join(',') });
			if (rows.length < 95) return;
		}
	},

	async batchDelete(c, params) {
		const { sendName, sendEmail, toEmail, subject, startTime, endTime, type } = params;

		// 只填通配符（如 %、_）等于匹配全部邮件，直接拒绝，避免误删整个邮件库
		const onlyWildcard = value => typeof value === 'string' && value.trim() !== '' && /^[%_\s]+$/.test(value);
		if ([sendName, sendEmail, toEmail, subject].some(onlyWildcard)) {
			throw new BizError(t('paramError'));
		}

		if (type !== undefined && !['eq', 'left', 'include'].includes(type)) {
			throw new BizError(t('paramError'), 400);
		}
		const conditions = [];
		for (const [column, value] of [[email.name, sendName], [email.subject, subject], [email.sendEmail, sendEmail], [email.toEmail, toEmail]]) {
			if (!value?.trim()) continue;
			if (type === 'left' || type === 'include') {
				const literal = value.replace(/[!%_]/g, '!$&');
				const pattern = `${type === 'include' ? '%' : ''}${literal}%`;
				conditions.push(sql`${column} LIKE ${pattern} ESCAPE '!'`);
			} else {
				conditions.push(sql`${column} COLLATE NOCASE = ${value}`);
			}
		}

		if (startTime || endTime) {
			const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);
			if (!valid(startTime) || !valid(endTime) || startTime >= endTime) {
				throw new BizError(t('paramError'), 400);
			}
			conditions.push(gte(email.createTime,`${startTime}`))
			conditions.push(lt(email.createTime,`${endTime}`))
		}

		if (conditions.length === 0) {
			return;
		}

		const emailIdsRow = await orm(c).select({emailId: email.emailId}).from(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).all();

		const emailIds = emailIdsRow.map(row => row.emailId);

		if (emailIds.length === 0){
			return;
		}

		await this.deleteByIds(c, emailIds);
	},

	async physicsDeleteByAccountId(c, accountId) {
		await attService.removeByAccountId(c, accountId);
		await c.env.db.prepare('DELETE FROM star WHERE email_id IN (SELECT email_id FROM email WHERE account_id = ?)').bind(accountId).run();
		await orm(c).delete(email).where(eq(email.accountId, accountId)).run();
	},

	async read(c, params, userId) {
		const emailIds = paramUtils.ids(params?.emailIds);
		// 原代码缺少 .run()，更新语句不会被执行
		for (const ids of paramUtils.chunk(emailIds)) {
			await orm(c).update(email).set({ unread: emailConst.unread.READ }).where(and(eq(email.userId, userId), inArray(email.emailId, ids))).run();
		}
	}
};

export default emailService;
