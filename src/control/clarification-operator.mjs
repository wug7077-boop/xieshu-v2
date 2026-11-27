import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isValidRepository } from '../domain/project.mjs';
import { projectStorePath } from './project-store.mjs';

const operatorName = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const digest = token => createHash('sha256').update(token).digest();
const authorityPath = (filename, repository) =>
  path.join(path.dirname(filename), 'clarification-authorities', repository.toLowerCase() + '.workbench.json');

export async function initClarificationOperator(repository, operator, {filename} = {}) {
  if (!isValidRepository(repository) || typeof operator !== 'string' || !operatorName.test(operator)) {
    throw new Error('需要仓库 owner/repo 和操作员名称');
  }
  const file = authorityPath(filename ?? await projectStorePath(), repository);
  const token = randomBytes(32).toString('base64url');
  mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  writeFileSync(file, JSON.stringify({operator, tokenHash: digest(token).toString('hex')}) + '\n',
    {flag: 'wx', mode: 0o600});
  return token;
}

export function clarificationOperator(ctx, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('请输入本仓调查审批口令');
  }
  let config;
  try {
    config = JSON.parse(readFileSync(authorityPath(ctx.filename, ctx.repository), 'utf8'));
    if (typeof config?.operator !== 'string' || !operatorName.test(config.operator) ||
        typeof config.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(config.tokenHash)) throw new Error();
  } catch {
    throw new Error('请在可信控制端配置本仓调查审批口令');
  }
  if (!timingSafeEqual(digest(token), Buffer.from(config.tokenHash, 'hex'))) {
    throw new Error('本仓调查审批口令不匹配');
  }
  return {type: 'operator-workbench', operator: config.operator};
}
