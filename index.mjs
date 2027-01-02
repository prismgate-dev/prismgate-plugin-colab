import { sessionProvider, checkResponse, failSession } from './session.mjs';

import { transcriptionJobs } from './transcription-jobs.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { asyncTranscription, resolveColabCli, resolveAccountConfigPath, executeColabRecipe } from './runner.mjs';
import { currentGoogleIdentity } from './google-web.mjs';

/**
 * Google Colab 独立 Node 插件（声明式配方清单 + 零硬编码隔离 CLI 执行器）。
 * 支持隔离网页登录 https://colab.research.google.com/、声明式 recipes.json CPU/T4 配方、
 * 按账号独立配置绑定与自动租约释放。
 */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const COLAB_MODELS = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'recipes.json'), 'utf8'));

function recipeAccelerator(model) {
  return model?.requiredTier === 'T4' ? 'T4' : 'CPU';
}

function recipeBadge(model) {
  return recipeAccelerator(model);
}

function recipeOfflineGuide(model, reason) {
  const tier = recipeBadge(model);
  return {
    label: '未连接',
    detail: reason || `${model?.title || model?.id} 需要 ${tier} 运行时，尚未绑定 CLI 或账号。`,
    actionLabel: '查看部署说明',
    action: 'open_notebook',
  };
}

function decorateRecipe(model, extra = {}) {
  const { computeTier: _legacyTier, ...rest } = model || {};
  const requiredTier = recipeAccelerator(model);
  return {
    ...rest,
    requiredTier,
    badge: recipeBadge(model),
    canTestWhenOffline: true,
    ...extra,
  };
}

function metricValue(info, key) {
  const item = Array.isArray(info?.metrics) ? info.metrics.find(row => row?.key === key) : null;
  return item ? item.value : undefined;
}

function eligibleGpuList(info) {
  if (Array.isArray(info?.eligibleGpus)) return info.eligibleGpus;
  const value = metricValue(info, 'eligibleGpus');
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.split(/\s*\/\s*/).filter(Boolean) : [];
}

function accountMetrics(balance) {
  const metrics = [];
  if (Number.isFinite(balance?.currentBalance)) {
    metrics.push({ key: 'computeUnits', label: '计算单元', value: balance.currentBalance, unit: 'CU' });
  }
  if (Number.isFinite(balance?.consumptionRateHourly)) {
    metrics.push({ key: 'unitsPerHour', label: '消耗速率', value: balance.consumptionRateHourly, unit: 'CU/h' });
  }
  if (Number.isSafeInteger(balance?.assignmentsCount) && balance.assignmentsCount >= 0) {
    metrics.push({ key: 'runtimeCount', label: '在线实例', value: balance.assignmentsCount, unit: '台' });
  }
  if (Array.isArray(balance?.eligibleGpus)) {
    metrics.push({ key: 'eligibleGpus', label: '可用算力', value: balance.eligibleGpus.join(' / ') });
  }
  return metrics;
}

function accountNote(metrics) {
  if (!metrics.length) return '尚未读取到可核实的计算单元与运行时信息';
  return metrics.map(item => item.label + ' ' + item.value + (item.unit ? ' ' + item.unit : '')).join('，');
}

// 纯预检，绝不在浏览模型、报价或刷新账号时申请机器。
export function planCompute(modelId, state = {}) {
  const model = COLAB_MODELS.find((m) => m.id === modelId);
  if (!model) return { action: 'unsupported' };
  const accelerator = recipeAccelerator(model);
  const { timeoutSeconds } = model;
  const plan = { accelerator, timeoutSeconds };
  const fallback = { action: 'wait_capacity' };
  if (!state.accountId) return { ...plan, action: 'select_account' };
  if (state.cliAccountId !== state.accountId) return { ...plan, action: 'bind_cli' };
  if (state.submissionUnknown) return { ...plan, action: 'reconcile' };
  const runtime = state.runtime;
  if (runtime?.id && runtime.accountId === state.accountId && runtime.accelerator === accelerator && runtime.connected) {
    if (runtime.busy !== false || (!runtime.managed && !runtime.approved)) return { ...plan, action: 'confirm_runtime' };
    const ready = Array.isArray(runtime.readyModels) && runtime.readyModels.includes(modelId);
    return { ...plan, runtimeId: runtime.id, action: ready ? 'reuse' : 'prepare', release: false };
  }
  if (state.allocationFailed || state.eligible === false) return { ...plan, ...fallback };
  return { ...plan, action: 'confirm_allocation', release: true };
}

const guides = () => [{
  title: 'MiniMax-H3 A100 量化版 Notebook',
  url: 'https://colab.research.google.com/github/prismgate-dev/prismgate-plugin-colab/blob/main/notebooks/MiniMax_H3_A100.ipynb',
  localFile: 'notebooks/MiniMax_H3_A100.ipynb',
}];

function offlineResponse(modelId) {
  const model = COLAB_MODELS.find((m) => m.id === modelId);
  if (!model) return { status: 400, body: { error: '未知算力模型' } };
  return {
    status: 501,
    body: {
      code: 'CLI_RUNTIME_UNBOUND',
      error: model.title + ' 需要 ' + recipeAccelerator(model) + ' 运行时，尚未绑定 CLI，未申请机器。',
    },
  };
}

// Colab 页面配置中的 UserInfo.subscription，只读取状态和套餐枚举。
function currentSubscription() {
  if (
    location.origin !== 'https://colab.research.google.com' ||
    !['0', null].includes(new URL(location.href).searchParams.get('authuser'))
  )
    return null;
  const config = typeof window.colabConfig === 'string' ? JSON.parse(window.colabConfig) : window.colabConfig;
  const subscription = config?.[0]?.[1];
  if (!Array.isArray(subscription) || ![2, 3, 5].includes(subscription[0])) return null;
  return subscription[4] === 1 ? 'Colab Pro' : subscription[4] === 2 ? 'Colab Pro+' : null;
}

// 显式清单（包括空数组）优先。缺少清单时只用已知套餐做预检，不代表有库存。
function recipeForAccount(model, info) {
  const gpu = recipeAccelerator(model);
  if (gpu === 'CPU') return { ...model };
  const eligibleGpus = eligibleGpuList(info);
  const { tier } = info || {};
  let reason;
  if (Array.isArray(eligibleGpus)) {
    if (!eligibleGpus.includes(gpu)) reason = '当前账号的 GPU 清单不包含 ' + gpu;
  } else if (!/^(?:Colab )?(?:Free|Pro\+?)$/i.test(tier || '')) {
    reason = '尚未确认 ' + gpu + ' 资格，请刷新账号权益';
  } else if (gpu === 'A100' && /free$/i.test(tier)) {
    reason = '当前免费档位未确认 A100 资格，请刷新账号权益';
  }
  return reason ? { ...model, offline: true, unavailableReason: reason } : { ...model };
}

async function readBalance(ctx, profileId) {
  const response = await ctx.webFetch(profileId, 'https://colab.research.google.com/tun/m/ccu-info?authuser=0', {
    headers: { Accept: 'application/json' },
    redirect: 'manual',
  });
  checkResponse(response);
  if (!response.ok) return null;
  const text = response.text().replace(/^\)\]\}'\s*/, '');
  if (/<title[^>]*>\s*(?:Sign in|登录)/i.test(text)) failSession('expired', '请重新登录 Colab');
  if (/<title[^>]*>\s*(?:Verify|Security check|身份验证)/i.test(text)) failSession('verification', '请完成 Colab 验证');
  const balance = JSON.parse(text);
  if (balance?.error) checkResponse({ status: balance.error.code });
  return balance;
}

export default ({ webProvider }) => {
  const jobs = transcriptionJobs();
  const base = sessionProvider(webProvider, {
    id: 'colab',
    webUrl: 'https://colab.research.google.com/',
    pageIdentity: currentGoogleIdentity,
    async readAccountInfo(ctx, { profileId }) {
      const [tier, balance] = await Promise.all([
        Promise.resolve()
          .then(() =>
            ctx.webEval(profileId, 'https://colab.research.google.com/', '(' + currentSubscription.toString() + ')()', {
              passive: true,
            }),
          )
          .catch(() => null),
        readBalance(ctx, profileId).catch(error => {
          if (error.markSessionFailure) throw error;
          return null;
        }),
      ]);
      const metrics = accountMetrics(balance);
      return { tier, metrics, note: accountNote(metrics) };
    },
    async discoverModels(_ctx, account) {
      return COLAB_MODELS.map(model => decorateRecipe(recipeForAccount(model, account.accountInfo)));
    },
    async execute(ctx, { account, model, body }) {
      return executeColabRecipe(ctx, {
        accountId: account.id,
        model: COLAB_MODELS.find(recipe => recipe.id === model),
        body: body || {},
      });
    },
    cookieDomains: ['.google.com', 'colab.research.google.com'],
    requiredCookies: [['__Secure-1PSID'], ['SAPISID']],
    guides,
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Google Colab 账号',
        session: { cookies },
      };
    },
  });

  return {
    ...base,
    async models(ctx, args = {}) {
      // 只重算本地权益，避免复用刷新权益前的目录，不申请运行时。
      const accounts = await base.accounts(ctx, 'accounts');
      const rows = await base.models(ctx, { ...args, force: true });
      const cli = Boolean(resolveColabCli(ctx));
      const requested = typeof args.accountId === 'string' && args.accountId ? args.accountId : '';
      const standalone = !accounts.length && !requested && !ctx.store.read('stopped') &&
        Boolean(resolveAccountConfigPath(ctx));
      return COLAB_MODELS.map(model => {
        const row = rows.find(item => item.id === model.id);
        const eligible = Array.isArray(row?.accountIds) ? row.accountIds : [];
        const scoped = requested ? eligible.filter(id => id === requested) : eligible;
        const boundIds = scoped.filter(id => resolveAccountConfigPath(ctx, id));
        const accountId = standalone ? undefined : boundIds[0];
        const planAccount = requested || accountId;
        const requestedBound = Boolean(requested && resolveAccountConfigPath(ctx, requested));
        const bound = standalone || (requested ? requestedBound : Boolean(accountId));
        let reason;
        if (!cli) reason = '未安装 Google Colab CLI';
        else if (requested && !eligible.includes(requested)) {
          reason = row?.unavailableMessage || '当前账号无权运行该配方';
        } else if (requested && !requestedBound) {
          reason = '该账号尚未绑定有效的 Google Colab CLI 配置，未执行。请先为该账号绑定 CLI，不会改用其他账号或默认配置。';
        } else if (!accountId && !standalone) {
          reason = scoped.some(id => !resolveAccountConfigPath(ctx, id))
            ? '可用账号尚未绑定有效的 Google Colab CLI 配置，未执行。请先为对应账号绑定 CLI。'
            : (row?.unavailableMessage || '暂无可用的 Colab 账号');
        }
        const offline = !cli || (!accountId && !standalone);
        return decorateRecipe({
          ...(row || model),
          offline,
          accountId: offline ? undefined : accountId,
          accountIds: offline ? [] : boundIds,
          eligibleAccountCount: offline ? 0 : (standalone ? row?.eligibleAccountCount : boundIds.length),
          ...(offline && { unavailableReason: reason, unavailableMessage: reason }),
          ...(offline && { offlineGuide: recipeOfflineGuide(model, reason) }),
          computePlan: {
            ...planCompute(model.id, {
              accountId: planAccount,
              cliAccountId: bound ? planAccount : undefined,
              eligible: Boolean((requested ? eligible.includes(requested) : accountId) || standalone),
            }),
            cliBinaryFound: cli,
            cliConfigBound: bound,
          },
        });
      });
    },
    async accounts(ctx, op, args = {}) {
      const rows = await base.accounts(ctx, op, args);
      if (op !== 'accounts' || !Array.isArray(rows)) return rows;
      return rows.map(row => {
        if (!row?.accountInfo) return row;
        const metrics = Array.isArray(row.accountInfo.metrics) ? row.accountInfo.metrics : [];
        return { ...row, accountInfo: { ...row.accountInfo, metrics } };
      });
    },
    async execute(ctx, req = {}) {
      if (req.task) return jobs.poll(ctx, req);
      const submit = execute => asyncTranscription(req.model || req.body?.model, req.body ?? {})
        ? jobs.submit(ctx, req, execute) : execute();
      const modelId = req.model || req.body?.model;
      const model = COLAB_MODELS.find(m => m.id === modelId);
      if (!model) return offlineResponse(modelId);
      const accounts = await base.accounts(ctx, 'accounts');
      const requested = typeof req.accountId === 'string' && req.accountId ? req.accountId : '';
      if (requested && !resolveAccountConfigPath(ctx, requested)) {
        return { status: 403, body: {
          code: 'CLI_ACCOUNT_UNBOUND',
          error: '该账号尚未绑定有效的 Google Colab CLI 配置，未执行。请先为该账号绑定 CLI，不会改用其他账号或默认配置。',
        } };
      }
      if (!accounts.length && !requested && !ctx.store.read('stopped')) {
        return submit(() => executeColabRecipe(ctx, { model, body: req.body || {} }));
      }
      const rows = await this.models(ctx, requested ? { accountId: requested } : {});
      const candidate = rows.find(row => row.id === modelId);
      if (!candidate?.accountId || (requested && candidate.accountId !== requested)) {
        if (!candidate?.computePlan?.cliBinaryFound) return offlineResponse(modelId);
        if (candidate?.computePlan?.cliConfigBound === false || candidate?.computePlan?.action === 'bind_cli') {
          return { status: 403, body: {
            code: 'CLI_ACCOUNT_UNBOUND',
            error: candidate?.unavailableMessage || '可用账号尚未绑定有效的 Google Colab CLI 配置，未执行。',
          } };
        }
        return { status: 403, body: {
          code: 'ACCOUNT_MODEL_UNAUTHORIZED', error: candidate?.unavailableMessage || '当前账号无权运行该配方',
        } };
      }
      return submit(() => base.execute(ctx, { ...req, accountId: requested || candidate.accountId, model: modelId }));
    },
  };
};
