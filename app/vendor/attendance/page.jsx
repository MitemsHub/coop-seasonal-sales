'use client'

// app/vendor/attendance/page.jsx
// The stand's attendance sheet for the exhibition.
//
// A short, warm form: how the exhibition felt, the raffle item being
// submitted, and a photo of it. The admin confirms it from Exhibition
// Operations → Attendance, and that confirmation is the thank-you the stand
// sees (as a toast, and here on the entry).
import { useCallback, useEffect, useRef, useState } from 'react'
import { BadgeCheck, Camera, Clock3, Images, Send } from 'lucide-react'
import Button from '../../components/ui/Button'
import Input from '../../components/ui/Input'
import Label from '../../components/ui/Label'
import Badge from '../../components/ui/Badge'
import Skeleton from '../../components/ui/Skeleton'
import { useToast } from '../../components/ui/Toast'

const fmtDate = (iso) => {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    })
  } catch {
    return ''
  }
}

export default function VendorAttendancePage() {
  const toast = useToast()
  const [loading, setLoading] = useState(true)
  const [entries, setEntries] = useState([])
  const [err, setErr] = useState('')
  const [experience, setExperience] = useState('')
  const [raffleItem, setRaffleItem] = useState('')
  const [photoUrl, setPhotoUrl] = useState('')
  const [photoName, setPhotoName] = useState('')
  const [uploading, setUploading] = useState(false)
  const [saving, setSaving] = useState(false)
  const fileRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/vendor/exhibition/attendance', { cache: 'no-store' })
      const json = await res.json().catch(() => null)
      if (json?.ok) setEntries(json.entries || [])
      else setErr(json?.error || 'Could not load your attendance.')
    } catch {
      setErr('Could not load your attendance.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const openEntry = entries.find((e) => e.status === 'Pending' || e.status === 'Confirmed') || null

  const pickPhoto = async (file) => {
    if (!file) return
    setUploading(true)
    setErr('')
    try {
      const body = new FormData()
      body.append('image', file)
      const res = await fetch('/api/vendor/exhibition/attendance/photo', { method: 'POST', body })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not upload that photo.')
      setPhotoUrl(json.url)
      setPhotoName(file.name || 'Raffle item photo')
      toast.success('Photo added.')
    } catch (e) {
      setErr(e.message || 'Could not upload that photo.')
    } finally {
      setUploading(false)
    }
  }

  const submit = async (event) => {
    event.preventDefault()
    setErr('')
    if (experience.trim().length < 5) {
      setErr('Tell us a little about your experience — a sentence is enough.')
      return
    }
    if (!raffleItem.trim()) {
      setErr('Enter the name of the raffle item you are submitting.')
      return
    }
    if (!photoUrl) {
      setErr('Add a photo of the raffle item.')
      return
    }
    setSaving(true)
    try {
      const res = await fetch('/api/vendor/exhibition/attendance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ experience, raffle_item: raffleItem, photo_url: photoUrl }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not submit your attendance.')
      toast.success('Submitted. The Coop will confirm it shortly.')
      setExperience('')
      setRaffleItem('')
      setPhotoUrl('')
      setPhotoName('')
      await load()
    } catch (e) {
      setErr(e.message || 'Could not submit your attendance.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6">
      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight text-fg sm:text-2xl">
          Attendance
        </h1>
        <p className="mt-1 text-sm text-muted">
          Thank you for being part of this exhibition. Tell us how it went, and submit the item
          you would like to enter into the raffle.
        </p>
      </header>

      {err ? (
        <div className="rounded-xl border border-danger/30 bg-danger-subtle px-3 py-2 text-sm text-danger-fg">
          {err}
        </div>
      ) : null}

      {loading ? (
        <Skeleton className="h-56 rounded-2xl" />
      ) : openEntry ? (
        <div className="space-y-3">
          <div className="rounded-2xl border border-line bg-surface p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Your entry
                </p>
                <h2 className="mt-1 font-display text-lg font-semibold text-fg">
                  {openEntry.raffle_item}
                </h2>
              </div>
              <Badge tone={openEntry.status === 'Confirmed' ? 'success' : 'warning'}>
                {openEntry.status === 'Confirmed' ? 'Confirmed' : 'Waiting for the Coop'}
              </Badge>
            </div>
            <p className="mt-3 whitespace-pre-line text-sm text-fg">{openEntry.experience}</p>
            {openEntry.photo_url ? (
              <a
                href={openEntry.photo_url}
                target="_blank"
                rel="noreferrer"
                className="mt-3 block overflow-hidden rounded-xl border border-line"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={openEntry.photo_url} alt={openEntry.raffle_item} className="h-48 w-full object-cover" />
              </a>
            ) : null}
            <p className="mt-3 flex items-center gap-1.5 text-xs text-muted">
              {openEntry.status === 'Confirmed' ? (
                <>
                  <BadgeCheck className="h-3.5 w-3.5 text-success" />
                  Confirmed {fmtDate(openEntry.confirmed_at)}
                  {openEntry.confirmed_by ? ` by ${openEntry.confirmed_by}` : ''} — thank you.
                </>
              ) : (
                <>
                  <Clock3 className="h-3.5 w-3.5" />
                  Submitted {fmtDate(openEntry.created_at)} · the Coop will confirm it.
                </>
              )}
            </p>
          </div>
          <p className="text-xs text-muted">
            One attendance entry per season. If something is wrong with it, ask the exhibition desk
            to reopen it.
          </p>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface p-5">
          <div>
            <Label htmlFor="experience">How was the exhibition for you?</Label>
            <textarea
              id="experience"
              value={experience}
              onChange={(e) => setExperience(e.target.value)}
              rows={4}
              maxLength={2000}
              placeholder="Enter how the exhibition went for your stand — footfall, what sold, anything the Coop should know."
              className="mt-1.5 w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-fg placeholder:text-muted focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
            />
          </div>

          <div>
            <Label htmlFor="raffle-item">Raffle item you are submitting</Label>
            <Input
              id="raffle-item"
              value={raffleItem}
              onChange={(e) => setRaffleItem(e.target.value)}
              maxLength={200}
              placeholder="Enter the name of the raffle item"
            />
          </div>

          <div>
            <Label htmlFor="raffle-photo">Photo of the item</Label>
            <input
              ref={fileRef}
              id="raffle-photo"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              onChange={(e) => pickPhoto(e.target.files?.[0])}
            />
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                leftIcon={Images}
                loading={uploading}
                onClick={() => fileRef.current?.click()}
              >
                {photoUrl ? 'Replace photo' : 'Choose photo'}
              </Button>
              {photoName ? <span className="text-xs text-muted">{photoName}</span> : null}
            </div>
            {photoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={photoUrl}
                alt="Raffle item"
                className="mt-3 h-40 w-full max-w-xs rounded-xl border border-line object-cover"
              />
            ) : (
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
                <Camera className="h-3.5 w-3.5" />
                JPG, PNG or WebP, up to 4MB.
              </p>
            )}
          </div>

          <div className="flex justify-end">
            <Button type="submit" leftIcon={Send} loading={saving} disabled={uploading}>
              Submit attendance
            </Button>
          </div>
        </form>
      )}

      {!loading && entries.length > 1 ? (
        <div className="rounded-2xl border border-line bg-surface p-5">
          <h2 className="text-sm font-semibold text-fg">Earlier entries</h2>
          <ul className="mt-2 divide-y divide-line-subtle">
            {entries.slice(1).map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="text-sm text-fg">{entry.raffle_item}</span>
                <span className="text-xs text-muted">
                  {fmtDate(entry.created_at)} · {entry.status}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
