const $ = id => document.getElementById(id);
async function refresh() {
  const doc = await (await fetch('/documents/data')).json();
  $('list').replaceChildren();
  if (!doc.title || !doc.title.toLowerCase().includes($('search').value.toLowerCase())) return;
  const item = document.createElement('article');
  const text = document.createElement('h3'); text.textContent = doc.title; text.dataset.testid = 'document-result';
  const detail = document.createElement('p'); detail.textContent = doc.description;
  const edit = document.createElement('button'); edit.textContent = 'Edit document'; edit.dataset.testid = 'edit';
  edit.onclick = () => { $('title').value = doc.title; $('description').value = doc.description; $('saved').textContent = 'Editing saved document'; };
  item.append(text, detail, edit); $('list').append(item);
}
$('new').onclick = () => { $('title').value = ''; $('description').value = ''; $('saved').textContent = 'New document'; };
$('save').onclick = async () => {
  if (!$('title').value.trim()) { $('saved').textContent = 'Title is required'; return; }
  await fetch('/documents/data', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:$('title').value,description:$('description').value})});
  $('saved').textContent = 'Document saved'; await refresh();
};
$('search').oninput = refresh;
$('attachment').onchange = async () => {
  const file = $('attachment').files[0];
  if (!file) { $('attachment-name').textContent = 'No attachment selected'; return; }
  $('attachment-name').textContent = 'Uploading attachment…';
  try {
    const response = await fetch('/documents/attachment', { method: 'POST', headers: { 'x-file-name': encodeURIComponent(file.name) }, body: file });
    const data = await response.json();
    $('attachment-name').textContent = response.ok ? `Attached ${data.name}` : 'Attachment rejected';
  } catch (_) { $('attachment-name').textContent = 'Attachment upload failed'; }
};
refresh();
