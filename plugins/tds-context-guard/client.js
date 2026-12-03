/**
 * Client half of @connorbless1990/tds-context-guard (Web). Renders a minimal warning
 * banner in `conversation.composer.dock` when the Host projection reports
 * `status === 'warn' || 'handoff'`.
 *
 * The banner reads the pre-computed projection value via the standard
 * `useProjection('tdsContextGuard')` session prop and drives three actions:
 *   - Continue in New Chat: ctx.sessions.create → navigate (uiWorkspace.openSession)
 *     → queue the pickup prompt.
 *   - Copy Pickup Prompt: clipboard.writeText(pickupPrompt).
 *   - Dismiss: local component state.
 */
window.__ModuleLoader__.load({
  id: '@connorbless1990/tds-context-guard',
  factory(require) {
    const React = require('react');
    const { useState, useCallback } = React;
    const h = React.createElement;

    const style = {
      banner: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border, #333)',
        background: 'var(--dsw-alias-surface, #111)',
        color: 'var(--dsw-alias-text, #eee)',
        fontSize: '13px',
        lineHeight: '1.4',
        margin: '0 12px',
      },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      actions: { display: 'flex', gap: '8px', marginTop: '2px' },
      btn: {
        padding: '4px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border, #444)',
        background: 'var(--dsw-alias-surface-raised, #222)',
        color: 'var(--dsw-alias-text, #eee)',
        cursor: 'pointer',
        fontSize: '12px',
      },
      primary: {
        padding: '4px 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-accent, #247bbf)',
        background: 'var(--dsw-alias-accent, #247bbf)',
        color: '#fff',
        cursor: 'pointer',
        fontSize: '12px',
      },
    };

    return {
      inject: ['slots', 'sessions', 'uiWorkspace', 'locale'],
      apply(ctx) {
        // Defined inside apply so the banner closes over the client `ctx` for
        // create / prompt / navigate actions.
        function ContextGuardBanner({ useProjection }) {
          const guard = useProjection('tdsContextGuard');
          const [dismissed, setDismissed] = useState(false);
          const [busy, setBusy] = useState(false);
          const [error, setError] = useState('');

          const onCopy = useCallback(async () => {
            try {
              await navigator.clipboard.writeText(guard?.pickupPrompt ?? '');
            } catch {
              /* clipboard unavailable — ignore */
            }
          }, [guard?.pickupPrompt]);

          const onContinue = useCallback(async () => {
            if (!guard) return;
            setBusy(true);
            setError('');
            try {
              const newId = await ctx.sessions.create({});
              ctx.uiWorkspace.openSession(newId);
              const binding = ctx.sessions.binding(newId);
              if (binding) {
                await binding.session.prompt([{ type: 'text', text: guard.pickupPrompt }], 'queue');
              }
            } catch (reason) {
              setError(reason instanceof Error ? reason.message : String(reason));
            } finally {
              setBusy(false);
            }
          }, [guard]);

          if (dismissed || !guard || (guard.status !== 'warn' && guard.status !== 'handoff')) {
            return null;
          }

          const isHandoff = guard.status === 'handoff';
          const title = isHandoff ? 'Context ceiling reached' : 'Context ceiling approaching';
          const sent = (guard.sentTokens ?? 0).toLocaleString();
          const handoff = (guard.handoffTokens ?? 0).toLocaleString();
          const cold = (guard.coldPingCostUsd ?? 0).toFixed(2);
          const fresh = (guard.freshPingCostUsd ?? 0).toFixed(3);

          return h('div', { style: style.banner, role: 'status' },
            h('div', { style: style.row },
              h('strong', null, title),
              h('span', null, `${sent} / ${handoff} tokens`),
              h('span', null, `\u00b7 next ping \u2248 $${cold} cold vs $${fresh} fresh-chat`),
            ),
            error ? h('div', null, error) : null,
            h('div', { style: style.actions },
              h('button', {
                type: 'button',
                style: style.primary,
                disabled: busy,
                onClick: () => { void onContinue(); },
              }, busy ? 'Continuing\u2026' : 'Continue in New Chat'),
              h('button', { type: 'button', style: style.btn, onClick: () => { void onCopy(); } }, 'Copy Pickup Prompt'),
              h('button', { type: 'button', style: style.btn, onClick: () => setDismissed(true) }, 'Dismiss'),
            ),
          );
        }

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'tds-context-guard',
          order: 20,
        }, ContextGuardBanner));
      },
    };
  },
});
