// Preload of the panel of grantPage.ts: a program's drag becomes the system's
// drag of its file, which only the main process can start.
import { ipcRenderer } from 'electron';
import { GRANT_CLOSE, GRANT_DRAG } from './grantPage';

addEventListener('dragstart', (e) => {
  e.preventDefault();
  const program = (e.target as Element).closest?.<HTMLElement>('[data-program]')?.dataset.program;
  if (program !== undefined) ipcRenderer.send(GRANT_DRAG, Number(program));
});
addEventListener('click', (e) => {
  if ((e.target as Element).closest('button')) ipcRenderer.send(GRANT_CLOSE);
});
