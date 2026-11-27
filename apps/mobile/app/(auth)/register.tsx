import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useRouter } from 'expo-router';
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { useServices } from '@/hooks/data';
import { friendlyError } from '@/ui/errors';
import { AuthHeader } from '@/ui/AuthHeader';
import { Banner, Button, Card, Field, Screen, T } from '@/ui/components';

const schema = z
  .object({
    displayName: z.string().trim().max(100, 'Too long'),
    email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
    password: z.string().min(10, 'At least 10 characters'),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, {
    path: ['confirm'],
    message: 'Passwords do not match',
  });
type Values = z.infer<typeof schema>;

export default function Register() {
  const router = useRouter();
  const services = useServices();
  const [error, setError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { displayName: '', email: '', password: '', confirm: '' },
  });

  const submit = handleSubmit(async (v) => {
    if (!services) return;
    setError(null);
    try {
      const user = await services.session.register(v.email, v.password, v.displayName);
      await services.adoptUser(user.id);
      void services.syncNow('register');
      router.replace('/');
    } catch (e) {
      setError(friendlyError(e));
    }
  });

  return (
    <Screen>
      <AuthHeader title="Create your account" />
      {error ? <Banner tone="danger" text={error} /> : null}
      <Card>
        <Controller
          control={control}
          name="displayName"
          render={({ field }) => (
            <Field
              label="Name (optional)"
              value={field.value}
              onChangeText={field.onChange}
              error={errors.displayName?.message}
            />
          )}
        />
        <Controller
          control={control}
          name="email"
          render={({ field }) => (
            <Field
              label="Email"
              value={field.value}
              onChangeText={field.onChange}
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              error={errors.email?.message}
            />
          )}
        />
        <Controller
          control={control}
          name="password"
          render={({ field }) => (
            <Field
              label="Password (10+ characters)"
              value={field.value}
              onChangeText={field.onChange}
              secureTextEntry
              autoCapitalize="none"
              error={errors.password?.message}
            />
          )}
        />
        <Controller
          control={control}
          name="confirm"
          render={({ field }) => (
            <Field
              label="Confirm password"
              value={field.value}
              onChangeText={field.onChange}
              secureTextEntry
              autoCapitalize="none"
              error={errors.confirm?.message}
            />
          )}
        />
        <Button
          title="Create account"
          onPress={submit}
          loading={isSubmitting}
          disabled={!services}
        />
      </Card>
      <T>
        Already registered?{' '}
        <Link href="/login" style={{ fontWeight: '700' }}>
          Sign in
        </Link>
      </T>
    </Screen>
  );
}
