const { processPendingEvents } = require('../services/eventService');
const { monitorDeadlines } = require('../services/eventSlaService');
const {
  monitorAppointmentReminders, processPendingAppointments
} = require('../services/appointmentService');
const { checkBloodInventoryAlerts } = require('../services/bloodService');

let timer;
let working = false;
let slaTimer;
let monitoringDeadlines = false;
let reminderTimer;
let processingReminders = false;
let inventoryAlertTimer;
let checkingInventory = false;

function startEventWorker() {
  if (!timer) {
    timer = setInterval(async () => {
      if (working) return;
      working = true;
      try {
        while (await processPendingEvents()) {
          // Drain the queue before the next polling interval.
        }
      } catch (error) {
        console.error('Event worker failed:', error);
      }
      try {
        await processPendingAppointments();
      } catch (error) {
        console.error('Appointment scheduler failed:', error);
      } finally {
        working = false;
      }
    }, 2000);
    timer.unref();
  }
  if (!slaTimer) {
    slaTimer = setInterval(async () => {
      if (monitoringDeadlines) return;
      monitoringDeadlines = true;
      try {
        await monitorDeadlines();
      } catch (error) {
        console.error('Event SLA monitor failed:', error);
      } finally {
        monitoringDeadlines = false;
      }
      if (!reminderTimer) {
        reminderTimer = setInterval(async () => {
          if (processingReminders) return;
          processingReminders = true;
          try {
            await monitorAppointmentReminders();
          } catch (error) {
            console.error('Appointment reminder monitor failed:', error);
          } finally {
            processingReminders = false;
          }
        }, 2000);
        reminderTimer.unref();
      }
      if (!inventoryAlertTimer) {
        inventoryAlertTimer = setInterval(async () => {
          if (checkingInventory) return;
          checkingInventory = true;
          try {
            await checkBloodInventoryAlerts();
          } catch (error) {
            console.error('Blood inventory alert monitor failed:', error);
          } finally {
            checkingInventory = false;
          }
        }, 10000);
        inventoryAlertTimer.unref();
      }
    }, 2000);
    slaTimer.unref();
  }
}

function getStatus() {
  return {
    running: Boolean(timer),
    processing: working,
    slaMonitoring: Boolean(slaTimer),
    checkingDeadlines: monitoringDeadlines,
    appointmentReminderMonitoring: Boolean(reminderTimer),
    processingAppointmentReminders: processingReminders,
    bloodInventoryMonitoring: Boolean(inventoryAlertTimer)
  };
}

module.exports = { startEventWorker, getStatus };