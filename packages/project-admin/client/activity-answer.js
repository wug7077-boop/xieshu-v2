import {add, request} from './ui.js';

const base = '/xieshu/communication/api/';
export function questionOf(view, item) {
  const thread = view.thread;
  if (!thread || thread.threadId !== item.threadId || thread.repository !== item.repository ||
      thread.releasedAt || (thread.mergedDelivery && thread.capabilities?.includes('pr-merge') !== false) ||
      !view.availableActions?.includes('answer')) return null;
  return view.requests?.find(q => q.requestId === item.requestId && q.stage === 'open') ?? null;
}

export function confirmed(receipt, item, op, answer) {
  const value = receipt?.resolution?.answer;
  return receipt?.type === 'input.resolved' && receipt.threadId === item.threadId &&
    receipt.resolution?.requestId === item.requestId && receipt.operationKey === op.operationKey &&
    receipt.actor?.principal === op.expectedPrincipal && receipt.actor?.entry === 'workbench' &&
    receipt.actor?.role === 'user' && Number.isSafeInteger(receipt.sequence) && receipt.sequence > 0 &&
    (answer.option != null ? value?.type === 'choice' && answer.option === value.option :
      value?.type === 'text' && answer.text === value.text);
}

export function definitiveRefusal(status,code) {
  return [400,401,403,404,405,413,415,422].includes(status) ||
    (status === 409 && ['principal-mismatch','request-not-open','thread-released','delivery-merged','target-invalid'].includes(code));
}

// A lost receipt can only be reconciled by reading the original thread.
// Do not persist question text, answers or machine secrets in browser storage.
export async function replyPanel(parent,item,notify,refresh) {
  const target = base + 'threads/' + encodeURIComponent(item.threadId);
  const slot = 'xieshu:answer:' + item.threadId + ':' + item.requestId;
  const status = add(parent,'p','正在核对原问题…','muted');
  const [view, service] = await Promise.all([request(null,target),request(null,base + 'service')]);
  if (!parent.isConnected) return;
  const q = questionOf(view,item);
  const principal = service.actor?.principal;
  const previous = sessionStorage.getItem(slot);
  if (previous) {
    const recorded = view.events?.some(e => e.type === 'input.resolved' && e.operationKey === previous &&
      e.resolution?.requestId === item.requestId && e.actor?.principal === principal);
    if (recorded) sessionStorage.removeItem(slot);
    status.textContent = recorded ? '已核对本次答复回执。' : '原操作回执待核对，请打开任务对话查看，未重新提交。';
    return;
  }
  if (!q || !principal) {
    status.textContent = '当前问题已处理或不可答复，请在原对话核对。';
    return;
  }
  status.textContent = '答复将交给原任务会话，不能代替合并批准。';
  const form = add(parent,'form','','answer');
  if (q.question !== item.summary) add(form,'strong',q.question);
  if (q.kind === 'choice') {
    for (const option of q.options ?? []) {
      const label = add(form,'label');
      const input = add(label,'input');
      Object.assign(input,{type:'radio',name:'choice',value:option,required:true});
      label.append(document.createTextNode(option));
    }
  } else {
    const field = add(form,'textarea');
    Object.assign(field,{rows:4,required:true,maxLength:20000,placeholder:'填写答复'});
    field.setAttribute('aria-label',q.question);
  }
  const submit = add(form,'button','提交答复','btn primary');
  submit.type = 'submit';
  form.onsubmit = async event => {
    event.preventDefault();
    const picked = q.kind === 'choice' ? form.querySelector(':checked')?.value : form.querySelector('textarea').value.trim();
    if (!picked || submit.disabled || !form.isConnected) return;
    const answer = q.kind === 'choice' ? {option:picked} : {text:picked};
    const op = {operationKey:crypto.randomUUID(),expectedPrincipal:principal};
    submit.disabled = true;
    try {
      if (sessionStorage.getItem(slot)) throw Error('请先核对原操作');
      sessionStorage.setItem(slot,op.operationKey);
      const response = await fetch(target + '/input-requests/' + encodeURIComponent(q.requestId) + '/answer',{
        method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...op,answer}),
      });
      const result = await response.json();
      if (definitiveRefusal(response.status,result.code)) {
        sessionStorage.removeItem(slot);
        notify(result.error || '问题或授权状态已变化，请核对原对话。');
      } else {
        if (!response.ok || !confirmed(result,item,op,answer)) throw Error('答复回执待核对');
        sessionStorage.removeItem(slot);
        notify('答复已保存。可在原任务对话跟进处理结果。');
      }
    } catch {
      notify('未确认答复结果。请核对原对话，系统不会自动重发。');
    }
    refresh();
  };
}
