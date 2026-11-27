import { Redirect } from 'expo-router';

/** Placeholder route for the center "+" button; the tab bar button navigates to /reminder/edit. */
export default function Add() {
  return <Redirect href="/reminder/edit" />;
}
