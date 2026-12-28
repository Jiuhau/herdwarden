// 引用现成的判断，不另存一份：总登记读取、拒绝和额度文字、低额度单次授权。
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config.mjs';
import { sharedScript } from './shared-scripts.mjs';

export { classifyReply, isQuotaError, isPolicyError, isTechnicalError } from '../../quota/lib/outcomes.mjs';

const { registry: { reader } } = loadConfig();
const load = (file) => import(pathToFileURL(file).href);
export const registry = await load(reader ?? sharedScript('bin/agents-registry.mjs'));

export const { verifyQuotaConsent, verifyNamedModel, claimQuotaConsent } = await load(sharedScript('bin/dispatch-quota-consent.mjs'));
