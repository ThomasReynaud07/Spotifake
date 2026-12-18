/**
 * Fenêtre « YouTube → MP3 » : le serveur local (yt-dlp + ffmpeg) convertit le lien en MP3 dans
 * le dossier « ~/Music/Spotifake/YouTube », qui rejoint ensuite la médiathèque.
 */
import { h, icon, replace } from './dom.js';

const jsonOrEmpty = (response) => response.json().catch(() => ({}));

/** Convertit un lien en suivant la progression. `onUpdate(job)` est appelé à chaque étape. */
export async function convertYoutube(app, url, onUpdate = () => {}) {
  const response = await fetch('/api/yt/convert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  const started = await jsonOrEmpty(response);
  if (!response.ok) throw new Error(started.error || 'Conversion refusée par le serveur.');

  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const poll = await fetch(`/api/yt/jobs/${encodeURIComponent(started.id)}`);
    const job = await jsonOrEmpty(poll);
    if (!poll.ok) throw new Error(job.error || 'Suivi de la conversion impossible.');
    onUpdate(job);
    if (job.state === 'error') throw new Error(job.error || 'La conversion a échoué.');
    if (job.state === 'done') {
      await app.library.syncServerFolder({ id: started.folderId, name: started.folderName });
      return job;
    }
  }
}

export async function openYoutubeDialog(app) {
  let tools = null;
  try {
    const response = await fetch('/api/yt/status');
    if (response.ok) tools = await response.json();
  } catch {
    /* serveur absent */
  }

  const missing = !tools ? 'Cette fonction demande le serveur local de Spotifake (npm start).' : [!tools.ytdlp && 'yt-dlp', !tools.ffmpeg && 'ffmpeg'].filter(Boolean);
  const unavailable = typeof missing === 'string' ? missing : missing.length ? `Outils manquants : ${missing.join(' et ')}. Installez-les avec « brew install ${missing.join(' ')} ».` : null;

  const input = h('input', { class: 'input', type: 'url', placeholder: 'https://www.youtube.com/watch?v=…', required: true, autocomplete: 'off', 'aria-label': 'Lien YouTube' });
  const status = h('p', { class: 'yt-status', role: 'status' });
  const fill = h('div', { class: 'fill' });
  const bar = h('div', { class: 'yt-progress', hidden: true }, h('div', { class: 'track' }, fill));
  const submit = h('button', { class: 'btn primary', type: 'submit' }, icon('download'), 'Convertir en MP3');
  const close = h('button', { class: 'btn ghost', type: 'button' }, 'Fermer');

  const overlay = h('div', { class: 'overlay modal' });
  const finish = () => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  const onKey = (event) => event.key === 'Escape' && finish();
  close.addEventListener('click', finish);

  let busy = false;
  const form = h(
    'form',
    {
      class: 'dialog yt',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'yt-title',
      onSubmit: async (event) => {
        event.preventDefault();
        if (busy || unavailable || !input.value.trim()) return;
        busy = true;
        submit.disabled = input.disabled = true;
        bar.hidden = false;
        fill.style.width = '0%';
        replace(status, 'Démarrage…');
        try {
          const job = await convertYoutube(app, input.value.trim(), (j) => {
            fill.style.width = `${Math.round(j.percent)}%`;
            replace(status, `${j.step}${j.title ? ` — ${j.title}` : ''} (${Math.round(j.percent)} %)`);
          });
          app.toast(`« ${job.title || 'Le son'} » a été converti et ajouté à votre médiathèque.`, 'success');
          finish();
        } catch (error) {
          busy = false;
          submit.disabled = input.disabled = false;
          bar.hidden = true;
          replace(status, '');
          app.toast(`Conversion impossible : ${error.message}`, 'error', 9000);
        }
      },
    },
    h('h2', { id: 'yt-title' }, 'YouTube → MP3'),
    h('p', { class: 'hint' }, 'Collez le lien d’une vidéo : elle est téléchargée sur votre ordinateur et convertie en MP3, puis ajoutée à votre médiathèque.'),
    unavailable
      ? h('div', { class: 'banner' }, icon('alert'), h('p', {}, unavailable))
      : h('div', { class: 'field' }, h('label', { for: 'yt-url' }, 'Lien YouTube'), Object.assign(input, { id: 'yt-url' })),
    bar,
    status,
    h('p', { class: 'hint yt-legal' }, 'À utiliser pour du contenu que vous avez le droit de copier : les conditions de YouTube et le droit d’auteur restent de votre responsabilité.'),
    h('div', { class: 'dialog-actions' }, h('span', { class: 'spacer' }), close, !unavailable && submit),
  );
  overlay.append(form);
  overlay.addEventListener('mousedown', (event) => event.target === overlay && !busy && finish());
  document.addEventListener('keydown', onKey);
  document.getElementById('overlay-root').append(overlay);
  input.focus();
}
