'use client'

// app/vendor/messages/page.jsx
// The stand's conversations with the members who bought from it.
import ExhibitionChat from '../../components/ExhibitionChat'

export default function VendorMessagesPage() {
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight text-fg sm:text-2xl">Messages</h1>
        <p className="mt-1 text-sm text-muted">
          Members who shopped at your stand can ask questions here. Reply here and they see it in
          their member portal.
        </p>
      </header>
      <ExhibitionChat
        role="vendor"
        apiBase="/api/vendor/exhibition/messages"
        emptyHint="A member appears here once they send you a message after shopping."
      />
    </div>
  )
}
