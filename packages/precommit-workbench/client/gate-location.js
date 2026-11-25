// 门禁管理页的地址：项目、视图、Run 和工作树都写在查询串里，刷新、后退与深链接据此恢复选择。

const views = ['delivery', 'project', 'hook'];
const formats = {
  repository: /^[a-zA-Z0-9][\w-]*\/[a-zA-Z0-9][\w.-]*$/,
  workflowId: /^[a-zA-Z0-9][\w.-]{0,99}$/,
  runId: /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i,
  identity: /^wt2:[a-zA-Z0-9_:-]{1,200}$/,
};

/** 从地址读取选择；缺省或不合法的值一律视为未选择，不猜测对象。 */
export function readLocation(search) {
  const params = new URLSearchParams(search);
  const value = key => formats[key].test(params.get(key) ?? '') ? params.get(key) : null;
  const workflowId = value('workflowId');
  return {
    repository: value('repository'),
    view: views.includes(params.get('view')) ? params.get('view') : 'delivery',
    workflowId,
    runId: workflowId ? value('runId') : null,
    identity: value('identity'),
  };
}

export function locationOf({repository, view, workflowId, runId, identity}, pathname) {
  const params = new URLSearchParams();
  for (const [key, item] of Object.entries({repository, view: views.indexOf(view) > 0 ? view : null, workflowId, runId, identity})) {
    if (item) params.set(key, item);
  }
  return params.size ? '?' + params : pathname;
}
