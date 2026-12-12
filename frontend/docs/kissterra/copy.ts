for (const sample of document.querySelectorAll('pre')) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rounded-md border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted';
  button.textContent = 'Copy command';
  button.setAttribute('aria-live', 'polite');
  let timeout: number;
  button.addEventListener('click', async () => {
    window.clearTimeout(timeout);
    try {
      await navigator.clipboard.writeText(sample.textContent ?? '');
      button.textContent = 'Copied';
    } catch {
      const selection = window.getSelection();
      selection?.selectAllChildren(sample);
      button.textContent = 'Copy manually';
    }
    timeout = window.setTimeout(() => { button.textContent = 'Copy command'; }, 2500);
  });
  const toolbar = document.createElement('div');
  toolbar.className = 'flex justify-end -mb-1';
  toolbar.append(button);
  sample.before(toolbar);
}
