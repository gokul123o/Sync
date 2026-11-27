import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useRouter } from 'expo-router';
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { API_URL, isApiConfigured } from '@/config';
import { useServices } from '@/hooks/data';
import { friendlyError } from '@/ui/errors';
import { AuthHeader } from '@/ui/AuthHeader';
import { Banner, Button, Card, Field, Screen, T } from '@/ui/components';

const schema = z.object({
  email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
  password: z.string().min(1, 'Password is required'),
});
type Values = z.infer<typeof schema>;

export default function Login() {
  const router = useRouter();
  const services = useServices();
  const [error, setError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { email: '', password: '' },
  });

  const submit = handleSubmit(async (v) => {
    if (!services) return;
    setError(null);
    try {
      const user = await services.session.login(v.email, v.password);
      await services.adoptUser(user.id);
      void services.syncNow('login');
      router.replace('/');
    } catch (e) {
      setError(friendlyError(e));
    }
  });

  return (
    <Screen>
      <AuthHeader title="Welcome back" />
      <T muted small>
        Connected to {isApiConfigured() ? API_URL : 'no server (not configured)'}
      </T>
      {error ? <Banner tone="danger" text={error} /> : null}
      <Card>
        <Controller
          control={control}
          name="email"
          render={({ field }) => (
            <Field
              label="Email"
              value={field.value}
              onChangeText={field.onChange}
              onBlur={field.onBlur}
              autoCapitalize="none"
              autoComplete="email"
              keyboardType="email-address"
              textContentType="emailAddress"
              error={errors.email?.message}
            />
          )}
        />
        <Controller
          control={control}
          name="password"
          render={({ field }) => (
            <Field
              label="Password"
              value={field.value}
              onChangeText={field.onChange}
              onBlur={field.onBlur}
              secureTextEntry
              autoCapitalize="none"
              autoComplete="password"
              textContentType="password"
              error={errors.password?.message}
            />
          )}
        />
        <Button title="Sign in" onPress={submit} loading={isSubmitting} disabled={!services} />
      </Card>
      <T>
        No account yet?{' '}
        <Link href="/register" style={{ fontWeight: '700' }}>
          Create one
        </Link>
      </T>
    </Screen>
  );
}
