export const TRANSACTIONAL_WELCOME_TYPE = 'transactional_welcome' as const;
export const CHRONOS_SIGNUP_WELCOME_SOURCE = 'chronos.clerk.user_created' as const;

export const transactionalWelcomeKey = (userId: string): string =>
  `${TRANSACTIONAL_WELCOME_TYPE}:${userId}`;
