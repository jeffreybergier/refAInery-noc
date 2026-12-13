const conversations = document.querySelector('#mess-conversations');
const history = document.querySelector('#mess-history');
const title = document.querySelector('#mess-history-label');
const status = document.querySelector('#mess-status');

function textElement(tag, text, classes) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (classes) element.className = classes;
  return element;
}

async function loadPreview() {
  const response = await fetch('/api/mess/preview');
  if (response.status === 401) { location.reload(); return; }
  if (response.status === 503) { status.textContent = 'MESS is not connected yet.'; return; }
  if (!response.ok) throw new Error('Could not load the preview.');
  const { conversations: list } = await response.json();
  status.textContent = 'Read-only preview · Sample conversations only';
  const buttons = list.map(chat => {
    const button = textElement('button', '', 'list-group-item list-group-item-action');
    button.type = 'button';
    button.append(textElement('span', chat.title, 'fw-semibold'), textElement('small', chat.service, 'd-block'));
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => show(chat, button));
    conversations.append(button);
    return button;
  });
  function show(chat, selected) {
    title.textContent = chat.title;
    for (const button of buttons) {
      button.classList.toggle('active', button === selected);
      button.setAttribute('aria-pressed', String(button === selected));
    }
    history.replaceChildren(...chat.messages.map(message => {
      const item = textElement('li', '', 'list-group-item');
      item.append(textElement('p', `${message.sender} · ${message.time}`, 'small fw-semibold mb-1'),
        textElement('p', message.text, 'mb-0 text-break'));
      return item;
    }));
  }
  if (list.length) show(list[0], buttons[0]);
}

loadPreview().catch(() => { status.textContent = 'Could not load the MESS preview. Refresh to try again.'; });
