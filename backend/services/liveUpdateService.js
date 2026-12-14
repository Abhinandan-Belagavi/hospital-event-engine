const subscribers = new Set();

function publishUpdate(update) {
  const staffRoles = update.roles || [];
  for (const subscriber of subscribers) {
    if (subscriber.kind === 'patient') {
      if (!update.patientId || String(subscriber.id) !== String(update.patientId)) continue;
    } else {
      if (!staffRoles.includes(subscriber.role)) continue;
      if (subscriber.role === 'DOCTOR' && update.requiresAssignedDoctor &&
          String(subscriber.id) !== String(update.targetStaffId) &&
          String(subscriber.id) !== String(update.previousStaffId)) continue;
    }
    try {
      subscriber.response.write(`event: update\ndata: ${JSON.stringify({
        type: update.type,
        eventId: update.eventId || null
      })}\n\n`);
    } catch (error) {
      subscriber.response.destroy(error);
      subscribers.delete(subscriber);
    }
  }
}

function subscribe(subscriber) {
  subscribers.add(subscriber);
  return () => subscribers.delete(subscriber);
}

module.exports = { publishUpdate, subscribe };
