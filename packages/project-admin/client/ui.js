function add(parent, tag, value = '', className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function facts(parent, values) {
  parent.replaceChildren();
  for (const [label, value, monospace] of values) {
    const row = add(parent, 'div');
    add(row, 'dt', label);
    add(row, 'dd', value ?? '—', monospace ? 'code' : undefined);
  }
}

function githubLink(parent, label, url, className) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return;
  const link = add(parent, 'a', label, className);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
}

function stamp(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

function badge(node, [label, tone]) {
  node.className = 'pill ' + tone;
  node.replaceChildren();
  add(node, 'span', '', 'dot').setAttribute('aria-hidden', 'true');
  add(node, 'span', label);
}

async function request(body, endpoint = 'api/projects') {
  const response = await fetch(
    endpoint,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

export {add, facts, githubLink, stamp, badge, request};
