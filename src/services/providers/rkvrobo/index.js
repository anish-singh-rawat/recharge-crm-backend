import { rkvroboRechargeService } from './recharge.service.js';
import { rkvroboWebhookService } from './webhook.service.js';
import { rkvroboMapperService } from './mapper.service.js';

export const rkvroboProvider = {
  recharge: (params) => rkvroboRechargeService.doRecharge(params),
  checkStatus: (uniqueId, options) => rkvroboRechargeService.checkStatus(uniqueId, options),
  checkWebhookDuplicate: (payload) => rkvroboWebhookService.checkDuplicate(payload),
  normaliseWebhook: (payload) => rkvroboWebhookService.normalise(payload),
  logWebhook: (data) => rkvroboWebhookService.logWebhook(data),
  mapResponse: (raw) => rkvroboMapperService.mapRechargeResponse(raw),
};

export {
  rkvroboRechargeService,
  rkvroboWebhookService,
  rkvroboMapperService,
};
