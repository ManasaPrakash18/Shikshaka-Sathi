-- ====================================================================
-- FIX SUPABASE AUTH 500: "Database error querying schema"
--
-- Run this in your Supabase SQL Editor if any Auth user row has NULL in
-- GoTrue string columns or if triggers are throwing unhandled exceptions.
-- ====================================================================

-- 1. Fix NULL string columns in auth.users that cause GoTrue 500 error
UPDATE auth.users 
SET 
    confirmation_token = COALESCE(confirmation_token, ''),
    recovery_token = COALESCE(recovery_token, ''),
    email_change = COALESCE(email_change, ''),
    email_change_token_new = COALESCE(email_change_token_new, ''),
    email_change_token_current = COALESCE(email_change_token_current, ''),
    phone_change = COALESCE(phone_change, ''),
    phone_change_token = COALESCE(phone_change_token, '')
WHERE 
    confirmation_token IS NULL OR 
    recovery_token IS NULL OR 
    email_change IS NULL OR 
    email_change_token_new IS NULL OR
    email_change_token_current IS NULL OR
    phone_change IS NULL OR
    phone_change_token IS NULL;

-- 2. Confirm email for master admin and all registered users
UPDATE auth.users 
SET email_confirmed_at = COALESCE(email_confirmed_at, NOW()) 
WHERE email_confirmed_at IS NULL;

-- 3. Ensure public.users has matching PLATFORM_ADMIN row
INSERT INTO public.users (
    id, school_id, role, name, phone, email, designation, status, created_at, updated_at
) VALUES (
    '71416c8a-72e8-41cc-95cc-429d3011b1e0',
    NULL,
    'PLATFORM_ADMIN',
    'H Prakash',
    '9999999999',
    'shikshaka.sathi.cce@gmail.com',
    'Staff',
    'ACTIVE',
    NOW(),
    NOW()
)
ON CONFLICT (id) DO UPDATE SET
    role = 'PLATFORM_ADMIN',
    name = 'H Prakash',
    email = 'shikshaka.sathi.cce@gmail.com',
    school_id = NULL,
    updated_at = NOW();
