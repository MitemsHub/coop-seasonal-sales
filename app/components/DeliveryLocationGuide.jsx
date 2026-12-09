// app/components/DeliveryLocationGuide.jsx
// One-time guide for a member who opens the shop before choosing where the
// goods should go. The selector lives in the "Branch & Department" card, which
// sits at the top right of the shop on a wide screen, so the message points
// there by name instead of adding a second picker.
'use client'

import { MapPin } from 'lucide-react'
import Modal from './ui/Modal'
import Button from './ui/Button'

export default function DeliveryLocationGuide({ open, onClose }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title="Choose your delivery location"
      footer={<Button onClick={onClose}>Got it</Button>}
    >
      <div className="flex items-start gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-subtle text-brand">
          <MapPin className="h-4 w-4" strokeWidth={2.2} />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-fg">
            Select your delivery location at the top right of this page.
          </p>
          <p className="mt-1 text-xs text-muted">
            The items and prices in the shop depend on the location you pick.
          </p>
        </div>
      </div>
    </Modal>
  )
}
