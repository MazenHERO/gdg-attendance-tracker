import crypto from 'node:crypto';

const VALID_MODES = new Set(['dry_run', 'memory_test', 'resend']);

function createProviderError(message, props = {}) {
  return Object.assign(new Error(message), props);
}

export function createEmailProvider({
  mode = 'dry_run',
  resendApiKey = '',
  fromAddress = 'GDG AASTMT <attendance@gdg-aastmt.example>',
  testRecipients = [],
  redirectTo = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Unsupported email provider mode: ${mode}`);
  }

  const normalizedRedirect = String(redirectTo || '').trim();
  const allowlist = new Set(
    (Array.isArray(testRecipients) ? testRecipients : String(testRecipients || '').split(','))
      .map((entry) => String(entry).trim().toLowerCase())
      .filter(Boolean),
  );

  const sentMessages = [];
  const reconcileMap = new Map();
  const faultsByKey = new Map();
  let globalFault = null;
  let uncertainOutcome = 'not_sent';

  function resolveRecipient(to) {
    const intendedTo = String(to || '').trim();
    if (!intendedTo) {
      throw createProviderError('Recipient email address is required', { permanent: true });
    }
    if (normalizedRedirect) {
      return { targetTo: normalizedRedirect, intendedTo };
    }
    if (allowlist.size > 0 && !allowlist.has(intendedTo.toLowerCase())) {
      throw createProviderError(
        `Refusing to send to "${intendedTo}": recipient is not in testRecipients allowlist`,
        { permanent: true },
      );
    }
    return { targetTo: intendedTo, intendedTo };
  }

  function setFault(idempotencyKeyOrAll, fault) {
    if (idempotencyKeyOrAll === null || idempotencyKeyOrAll === undefined) {
      globalFault = fault ?? null;
      if (fault === null) faultsByKey.clear();
      return;
    }
    if (idempotencyKeyOrAll === 'all' || idempotencyKeyOrAll === '*') {
      globalFault = fault ?? null;
      return;
    }
    if (fault === null) {
      faultsByKey.delete(idempotencyKeyOrAll);
    } else {
      faultsByKey.set(idempotencyKeyOrAll, fault);
    }
  }

  function setUncertainOutcome(outcome) {
    if (outcome !== 'sent' && outcome !== 'not_sent') {
      throw new Error(`Invalid uncertain outcome: ${outcome}`);
    }
    uncertainOutcome = outcome;
  }

  async function send({ to, replyTo, subject, text, idempotencyKey }) {
    const { targetTo, intendedTo } = resolveRecipient(to);

    if (mode === 'dry_run') {
      return {
        status: 'dry_run',
        idempotencyKey,
        to: targetTo,
        intendedTo,
      };
    }

    if (mode === 'memory_test') {
      const existing = sentMessages.find((m) => idempotencyKey && m.idempotencyKey === idempotencyKey);
      if (existing) {
        return {
          providerMessageId: existing.providerMessageId,
          accepted: true,
          to: existing.to,
          intendedTo: existing.intendedTo,
        };
      }

      const activeFault = (idempotencyKey && faultsByKey.get(idempotencyKey)) || globalFault;
      if (activeFault === 'uncertain') {
        if (uncertainOutcome === 'sent') {
          const providerMessageId = `mem_${crypto.randomUUID()}`;
          sentMessages.push({
            from: fromAddress,
            to: targetTo,
            intendedTo,
            replyTo: replyTo || null,
            subject,
            text,
            idempotencyKey,
            providerMessageId,
          });
          if (idempotencyKey) {
            reconcileMap.set(idempotencyKey, { state: 'sent', providerMessageId });
          }
        } else if (idempotencyKey) {
          reconcileMap.set(idempotencyKey, { state: 'not_sent' });
        }
        throw createProviderError('Timed out waiting for mail provider', {
          network: true,
          uncertain: true,
        });
      }

      if (activeFault === 'fail') {
        if (idempotencyKey) {
          reconcileMap.set(idempotencyKey, { state: 'not_sent' });
        }
        throw createProviderError('Mailbox rejected', { permanent: true });
      }

      const providerMessageId = `mem_${crypto.randomUUID()}`;
      sentMessages.push({
        from: fromAddress,
        to: targetTo,
        intendedTo,
        replyTo: replyTo || null,
        subject,
        text,
        idempotencyKey,
        providerMessageId,
      });
      if (idempotencyKey) {
        reconcileMap.set(idempotencyKey, { state: 'sent', providerMessageId });
      }
      return {
        providerMessageId,
        accepted: true,
        to: targetTo,
        intendedTo,
      };
    }

    // mode === 'resend'
    if (!resendApiKey) {
      throw createProviderError('Resend API key is not configured', { permanent: true });
    }
    if (typeof fetchImpl !== 'function') {
      throw createProviderError('Fetch implementation is unavailable', { network: true, uncertain: true });
    }

    const payload = {
      from: fromAddress,
      to: [targetTo],
      subject,
      text,
    };
    if (replyTo) {
      payload.reply_to = replyTo;
    }

    let response;
    try {
      response = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw createProviderError(err?.message || 'Network error calling Resend', {
        network: true,
        uncertain: true,
      });
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (response.status >= 500) {
      throw createProviderError(
        data?.message || `Resend upstream error (${response.status})`,
        { network: true, uncertain: true, status: response.status },
      );
    }

    if (!response.ok) {
      throw createProviderError(
        data?.message || `Resend rejected email (${response.status})`,
        { permanent: true, status: response.status },
      );
    }

    return {
      providerMessageId: data?.id || null,
      accepted: true,
      to: targetTo,
      intendedTo,
    };
  }

  async function reconcile({ idempotencyKey, providerMessageId } = {}) {
    if (mode === 'dry_run') {
      return { state: 'not_sent' };
    }

    if (mode === 'memory_test') {
      if (idempotencyKey && reconcileMap.has(idempotencyKey)) {
        const entry = reconcileMap.get(idempotencyKey);
        return {
          state: entry.state,
          ...(entry.providerMessageId ? { providerMessageId: entry.providerMessageId } : {}),
        };
      }
      if (providerMessageId) {
        const match = sentMessages.find((m) => m.providerMessageId === providerMessageId);
        if (match) {
          return { state: 'sent', providerMessageId: match.providerMessageId };
        }
      }
      return { state: 'unknown' };
    }

    // mode === 'resend'
    if (providerMessageId && resendApiKey && typeof fetchImpl === 'function') {
      try {
        const response = await fetchImpl(
          `https://api.resend.com/emails/${encodeURIComponent(providerMessageId)}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
            },
          },
        );
        if (response.status === 200) {
          return { state: 'sent', providerMessageId };
        }
      } catch {
        return { state: 'unknown' };
      }
    }

    return { state: 'unknown' };
  }

  return {
    mode,
    sentMessages,
    reconcileMap,
    setFault,
    setUncertainOutcome,
    send,
    reconcile,
  };
}
