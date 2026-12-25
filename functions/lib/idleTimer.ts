/**
 * The timer behind POST /api/tournaments/idle, a Worker of its own
 * (config/idle-timer.toml): Pages Functions have none, and GitHub starts a
 * 15-minute schedule only a few times a day.
 */
export default {
  async scheduled(_event: unknown, env: { IDLE_SWEEP_TOKEN: string }): Promise<void> {
    const answer = await fetch('https://ciphermaniac-events.pages.dev/api/tournaments/idle', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.IDLE_SWEEP_TOKEN}` }
    });
    if (!answer.ok) {
      throw new Error(`The idle sweep answered ${answer.status}`);
    }
  }
};
