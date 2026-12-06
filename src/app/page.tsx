'use client';

import React from 'react';
import { useAuth, isAuthorizedPlatformAdmin } from '@/lib/context/AuthContext';
import DashboardPage from './dashboard/page';
import PlatformAdminPage from './platform-admin/page';

export default function HomePage() {
  const { currentUser } = useAuth();

  if (isAuthorizedPlatformAdmin(currentUser)) {
    return <PlatformAdminPage />;
  }

  return <DashboardPage />;
}
