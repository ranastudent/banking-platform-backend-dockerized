-- Blocking, suspending or re-activating a user is now asked for by one admin and approved by another.
ALTER TYPE "AdminChangeType" ADD VALUE 'USER_STATUS';
