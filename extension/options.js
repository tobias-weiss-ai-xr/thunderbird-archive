const BASE = 'http://127.0.0.1:8642';
const $ = (id) => document.getElementById(id);
const esc = (s) => (s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

let timer;
async function search() {
  const v = $('q').value.trim();
  const d = await fetch(`${BASE}/api/archive/search?q=${encodeURIComponent(v)}`).then((r) => r.json());
  $('n').textContent = d.total + ' Treffer';
  $('rows').innerHTML = d.hits.length
    ? d.hits.map((h) => `<tr data-s="${h.sha}"><td class="d">${esc((h.date || '').slice(0, 22))}</td><td class="f">${esc(h.from)}</td><td class="s">${esc(h.subject)}</td><td class="f">${esc(h.folder)}</td></tr>`).join('')
    : '<tr><td colspan="4">nichts gefunden</td></tr>';
}

async function show(sha) {
  const d = await fetch(`${BASE}/api/archive/message?sha=${sha}`).then((r) => r.json());
  if (!d.success) { alert(d.error); return; }
  $('vsub').textContent = d.subject || '(ohne Betreff)';
  $('vmeta').textContent = `${d.from} → ${d.to} · ${d.date} · ${d.folder}`;
  $('vtext').textContent = d.text;
  $('view').hidden = false;
  $('view').scrollIntoView({ behavior: 'smooth' });
}

$('q').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(search, 150);
});
$('rows').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-s]');
  if (tr) show(tr.dataset.s);
});
search();
