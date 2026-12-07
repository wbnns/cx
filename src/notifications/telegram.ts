export async function sendTelegram(
  botToken: string,
  chatId: string,
  message: string,
): Promise<void> {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'Markdown',
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    // Markdown that Telegram cannot parse returns 400: send it again as plain text.
    if (response.status === 400 && /parse entities/i.test(body)) {
      const retry = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message }),
      });
      if (retry.ok) return;
      throw new Error(`Telegram API error ${retry.status}: ${await retry.text()}`);
    }
    throw new Error(`Telegram API error ${response.status}: ${body}`);
  }
}
