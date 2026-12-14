const patientForm = document.querySelector('#patient-login-form');
const patientMessage = document.querySelector('#patient-login-message');

patientForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = patientForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  HospitalApp.setMessage(patientMessage, 'Signing in…');
  try {
    const form = new FormData(patientForm);
    const result = await HospitalApp.api('/api/auth/patient/login', {
      method: 'POST',
      body: JSON.stringify({ patientId: form.get('patientId'), password: form.get('password') })
    });
    HospitalApp.setAuth('PATIENT', result.token);
    window.location.assign(result.redirect);
  } catch (error) {
    HospitalApp.setMessage(patientMessage, error.message, 'error');
    submit.disabled = false;
  }
});