const staffForm = document.querySelector('#staff-login-form');
const staffMessage = document.querySelector('#staff-login-message');

staffForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = staffForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  HospitalApp.setMessage(staffMessage, 'Signing in…');
  try {
    const form = new FormData(staffForm);
    const result = await HospitalApp.api('/api/auth/staff/login', {
      method: 'POST',
      body: JSON.stringify({ email: form.get('email'), password: form.get('password') })
    });
    HospitalApp.setAuth('STAFF', result.token);
    window.location.assign(result.redirect);
  } catch (error) {
    HospitalApp.setMessage(staffMessage, error.message, 'error');
    submit.disabled = false;
  }
});