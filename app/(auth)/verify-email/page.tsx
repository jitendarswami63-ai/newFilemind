import type { Metadata } from 'next'
import { Suspense } from 'react'
import { VerifyEmailForm } from '@/components/auth/VerifyEmailForm'

export const metadata: Metadata = {
  title: 'Verify Your Email',
  description: 'Verify your FileMind email address to activate your secure workspace.',
  robots: {
    index: false,
    follow: false,
  },
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={null}>
      <VerifyEmailForm />
    </Suspense>
  )
}
