import { isValidBranch, isValidRepository } from '@xieshu-v2/domain/project';

// 实时记录和签收字段共用 test(value) 接口，仓库与分支的语法由项目接入定义。
export const REPOSITORY = Object.freeze({ test: isValidRepository });
export const BRANCH = Object.freeze({ test: isValidBranch });
