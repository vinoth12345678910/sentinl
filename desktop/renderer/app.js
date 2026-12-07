const $ = (s) => document.querySelector(s);
const el = (t, props = {}, ...kids) => { const n = Object.assign(document.createElement(t), props); kids.forEach((k) => n.append(k)); return n; };
async function render() {
  const list = await window.sentinel.list();
  const box = $('#list'); box.replaceChildren();
  if (!list.length) box.append(el('p', { textContent: 'No servers yet. Add the address of your Sentinel server below.' }));
  for (const i of list) {
    box.append(el('div', { className: 'row' }, el('span', { className: `dot ${i.online ? 'on' : ''}` }),
      el('div', { className: 'grow' }, el('b', { textContent: i.name }), el('small', { textContent: i.url })),
      el('button', { textContent: 'Open', onclick: () => window.sentinel.open(i.id) }),
      el('button', { className: 'g', textContent: 'Remove', onclick: async () => { await window.sentinel.remove(i.id); render(); } })));
  }
}
$('#add').onclick = async () => {
  $('#e').textContent = '';
  try { await window.sentinel.add({ name: $('#n').value, url: $('#u').value }); $('#n').value = ''; $('#u').value = ''; render(); }
  catch (err) { $('#e').textContent = String(err.message || err).replace(/^Error invoking remote method[^:]*: Error: /, ''); }
};
render(); setInterval(render, 15000);
