function requiredEnv(name, fallbackNames = []) {
  const names = [name, ...fallbackNames];
  for (const key of names) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  throw new Error(`Missing ${names.join(" or ")}.`);
}

export function getFirebaseConfig() {
  return {
    apiKey: requiredEnv("FIREBASE_API_KEY", ["NEXT_PUBLIC_FIREBASE_API_KEY"]),
    projectId: requiredEnv("FIREBASE_PROJECT_ID", ["NEXT_PUBLIC_FIREBASE_PROJECT_ID"]),
  };
}
