const { api, setMessage } = HospitalApp;
const portal = document.body.dataset.portal;
const requestForm = document.querySelector('#reset-request-form');
const confirmForm = document.querySelector('#reset-confirm-form');
const message = document.querySelector('#reset-message');

requestForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = requestForm.querySelector('button[type="submit"]');
  const email = new FormData(requestForm).get('email');
  submit.disabled = true;
  setMessage(message, 'Requesting a verification code…');
  try {
    const result = await api('/api/auth/password-reset/request', {
      method: 'POST',
      body: JSON.stringify({ portal, email })
    });
    setMessage(message, result.message, 'success');
    confirmForm.classList.remove('hidden');
    confirmForm.querySelector('#code').focus();
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    submit.disabled = false;
  }
});

confirmForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = new FormData(confirmForm);
  if (fields.get('newPassword') !== fields.get('confirmPassword')) {
    setMessage(message, 'The new passwords do not match.', 'error');
    return;
  }
  const submit = confirmForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const result = await api('/api/auth/password-reset/confirm', {
      method: 'POST',
      body: JSON.stringify({
        portal,
        email: new FormData(requestForm).get('email'),
        code: fields.get('code'),
        newPassword: fields.get('newPassword')
      })
    });
    confirmForm.reset();
    setMessage(message, result.message, 'success');
  } catch (error) {
    setMessage(message, error.message, 'error');
  } finally {
    submit.disabled = false;
  }
});
