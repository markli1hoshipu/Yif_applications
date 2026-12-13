import { defineRouting } from 'next-intl/routing';
import { createNavigation } from 'next-intl/navigation';

export const routing = defineRouting({
  locales: ['en', 'zh'],
  defaultLocale: 'en',
  localePrefix: 'always',
  // Always land on English; don't switch to zh from Accept-Language or an old NEXT_LOCALE cookie
  localeDetection: false
});

export const { Link, redirect, usePathname, useRouter } = createNavigation(routing);
