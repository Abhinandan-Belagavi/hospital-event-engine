const { api, escapeHtml, setMessage } = HospitalApp;
const emergencyRegisterForm = document.querySelector('#emergency-register-form');

async function loadEmergencyDoctors() {
  const { doctors } = await api('/api/emergency/doctors');
  const select = document.querySelector('#emergency-doctor');
  select.innerHTML = '<option value="">Not assigned</option>' + doctors.map(doctor =>
    `<option value="${doctor.id}">${escapeHtml(doctor.name)}</option>`
  ).join('');
}

emergencyRegisterForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = emergencyRegisterForm.querySelector('button[type="submit"]');
  button.disabled = true;
  const fields = new FormData(emergencyRegisterForm);
  try {
    const { patient } = await api('/api/emergency/patients', {
      method: 'POST',
      body: JSON.stringify({
        name: fields.get('name'), email: fields.get('email'),
        mobileNumber: fields.get('mobileNumber'), address: fields.get('address'),
        dateOfBirth: fields.get('dateOfBirth'), gender: fields.get('gender'),
        bloodGroup: fields.get('bloodGroup'), emergencyContact: fields.get('emergencyContact'),
        doctorId: fields.get('doctorId') || null
      })
    });
    emergencyRegisterForm.reset();
    setMessage(
      document.querySelector('#emergency-register-message'),
      `Critical patient registered (${patient.patientCode}); portal credentials were emailed.`,
      'success'
    );
  } catch (error) {
    setMessage(document.querySelector('#emergency-register-message'), error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

loadEmergencyDoctors().catch(error => {
  setMessage(document.querySelector('#page-message'), error.message, 'error');
});
HospitalRoleDashboard.start({ role: 'EMERGENCY_STAFF', endpoint: '/api/emergency' });