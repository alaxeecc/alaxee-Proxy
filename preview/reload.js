// Development preview only: the extension itself never loads this script.
// Reload only after a file-change event, not on SSE reconnect.
const previewChanges = new EventSource('/__events');
previewChanges.addEventListener('change', () => location.reload());
