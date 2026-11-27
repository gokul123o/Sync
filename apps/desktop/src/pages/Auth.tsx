import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { API_URL, isApiConfigured } from '@/config';
import { friendlyError } from '@/ui/errors';
import { z } from 'zod';
import { useServices } from '~/hooks';
import { Banner, Button, Card, Field, Icon } from '~/ui/components';

const login = z.object({
  email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
  password: z.string().min(1, 'Password is required'),
});
const register = z
  .object({
    displayName: z.string().trim().max(100, 'Too long'),
    email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
    password: z.string().min(10, 'At least 10 characters'),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'Passwords do not match' });

export function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const s = useServices();
  const navigate = useNavigate();
  const [values, setValues] = useState({ displayName: '', email: '', password: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isLogin = mode === 'login';
  const set = (k: keyof typeof values) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setValues({ ...values, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setServerError(null);
    const parsed = (isLogin ? login : register).safeParse(values);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path[0])] = i.message;
      setErrors(next);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const user = isLogin
        ? await s.session.login(values.email, values.password)
        : await s.session.register(values.email, values.password, values.displayName);
      await s.adoptUser(user.id);
      void s.syncNow(isLogin ? 'login' : 'register');
      navigate('/', { replace: true });
    } catch (err) {
      setServerError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <div className="auth-art" aria-hidden="true">
        <div className="brandline">
          <span className="brand-mark" style={{ width: 44, height: 44, marginBottom: 14 }}>
            <Icon name="leaf" size={24} />
          </span>
          <h1>LifeSync</h1>
          <p className="muted">Your life. In sync.</p>
        </div>
        <svg viewBox="0 0 480 220" preserveAspectRatio="xMidYMax slice">
          <circle cx="380" cy="60" r="22" fill="var(--panel)" opacity="0.75" />
          <path d="M0 150 L70 84 L130 134 L200 58 L285 146 L350 98 L420 150 L480 112 V220 H0 Z" fill="var(--primary)" opacity="0.32" />
          <path d="M0 172 L86 108 L158 158 L236 94 L318 166 L396 122 L480 168 V220 H0 Z" fill="var(--primary)" opacity="0.58" />
          <path d="M0 192 C80 172 160 200 240 188 C320 176 400 200 480 186 V220 H0 Z" fill="var(--primary)" />
        </svg>
      </div>
      <div className="auth">
      <h1>{isLogin ? 'Welcome back' : 'Create your account'}</h1>
      <span className="muted small">Connected to {isApiConfigured() ? API_URL : 'no server (not configured)'}</span>
      {serverError ? <Banner tone="danger">{serverError}</Banner> : null}
      <Card>
        <form onSubmit={submit} noValidate className="stack">
          {!isLogin ? (
            <Field
              id="name"
              label="Name (optional)"
              value={values.displayName}
              onChange={set('displayName')}
              error={errors.displayName}
            />
          ) : null}
          <Field
            id="email"
            label="Email"
            type="email"
            autoComplete="email"
            autoFocus
            value={values.email}
            onChange={set('email')}
            error={errors.email}
          />
          <Field
            id="password"
            label={isLogin ? 'Password' : 'Password (10+ characters)'}
            type="password"
            autoComplete={isLogin ? 'current-password' : 'new-password'}
            value={values.password}
            onChange={set('password')}
            error={errors.password}
          />
          {!isLogin ? (
            <Field
              id="confirm"
              label="Confirm password"
              type="password"
              autoComplete="new-password"
              value={values.confirm}
              onChange={set('confirm')}
              error={errors.confirm}
            />
          ) : null}
          <Button type="submit" busy={busy}>
            {isLogin ? 'Sign in' : 'Create account'}
          </Button>
        </form>
      </Card>
      <span>
        {isLogin ? (
          <>
            No account yet? <Link to="/register">Create one</Link>
          </>
        ) : (
          <>
            Already registered? <Link to="/">Sign in</Link>
          </>
        )}
      </span>
      </div>
    </div>
  );
}
