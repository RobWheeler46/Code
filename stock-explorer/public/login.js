const $ = s => document.querySelector(s);
$('#f').addEventListener('submit', async e => {
  e.preventDefault(); $('#err').textContent = ''; $('#go').disabled = true;
  try {
    const r = await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value, code: $('#code').value }) });
    if (r.ok) return location.replace('/');
    const j = await r.json().catch(() => ({}));
    $('#err').textContent = j.detail || 'Sign in failed.'; $('#code').value = ''; $('#code').focus();
  } catch { $('#err').textContent = 'Could not reach the server. Try again.'; }
  $('#go').disabled = false;
});
