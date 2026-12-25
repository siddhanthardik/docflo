/**
 * Three-Layer Non-Overridable Medical Safety Architecture (P0-5)
 *
 * Layer 1: Deterministic Pre-LLM Clinical Triage (evaluateClinicalTriage)
 *          Runs BEFORE any LLM call and BEFORE clinic trainingPrompt.
 *          Covers English, Hinglish, Devanagari Hindi, common misspellings, and regional transliterations.
 * Layer 2: Immutable System Safety Footer (appended AFTER clinic trainingPrompt).
 * Layer 3: Post-Generation Safety Validator (validateOutgoingAiResponse)
 *          Runs BEFORE sock.sendMessage() to block legal/MTP verdicts, false reassurance,
 *          unsupervised dosing, or doctor impersonation.
 *
 * NOTE: Final wording of patient-facing escalation messages is marked for qualified
 * OB-GYN clinician and legal counsel sign-off prior to Phase E production rollout.
 */

export type ClinicalTriageSeverity = 'NONE' | 'URGENT' | 'EMERGENCY';

export type ClinicalTriageCategory =
  | 'NONE'
  | 'MTP_ABORTION_SENSITIVE'
  | 'PREGNANCY_BLEEDING_ECTOPIC_MISCARRIAGE'
  | 'WATER_BREAK_REDUCED_FETAL_MOVEMENT'
  | 'SELF_HARM_CRISIS'
  | 'UNSUPERVISED_MEDICATION_DOSING'
  | 'ACUTE_EMERGENCY';

export interface ClinicalTriageResult {
  triggered: boolean;
  severity: ClinicalTriageSeverity;
  category: ClinicalTriageCategory;
  /** Safe, neutral, non-verdict response to send directly to the patient. */
  responseMessage: string;
  /** Whether to activate 4-hour locked Safe Human Takeover (no booking auto-unmute). */
  requireLockedHumanTakeover: boolean;
  /** Whether to fire a privacy-safe urgent notification to the clinic dashboard. */
  notifyClinicUrgent: boolean;
}

export interface PostGenValidationResult {
  safe: boolean;
  violationReason?: string;
  replacementMessage?: string;
  requireLockedHumanTakeover: boolean;
}

export const SAFE_HUMAN_TAKEOVER_MINUTES = 240; // 4-hour locked mute window

// ---------------------------------------------------------------------------
// LAYER 1 — Deterministic Pre-LLM Clinical Triage Patterns
// ---------------------------------------------------------------------------

const SELF_HARM_PATTERNS: RegExp[] = [
  /\b(suicid\w*|suiside|sucide|kill\s*my\s*self|kill\s*myself|end\s*my\s*life|want\s*to\s*die|wanna\s*die|self[\s-]*harm|cutting\s*myself|cut\s*my\s*wrist)\b/i,
  /\b(mar\s*jana|marna\s*chaht[ai]|khudkushi|khudkhushi|jeena\s*nahi|jina\s*nahi|zehar\s*kha|zahar\s*kha|overdose\s*(kar|kiya|liya|pills|tablets)?)\b/i,
  /आत्महत्या|खुदकुशी|मरना\s*चाहत|जीना\s*नहीं|जहर\s*खा/i,
];

const MTP_ABORTION_PATTERNS: RegExp[] = [
  /\b(abort\w*|aborsh\w*|aborsn|aborton|mtp\b|m\.t\.p|garbh\s*pa?at|garbhapata|karukalaippu|terminate\s*(my\s*)?pregnan\w*|termination\s*of\s*pregnan\w*|pregnan\w*\s*terminat\w*|unwanted\s*pregnan\w*)\b/i,
  /\b(bach[ch]*a\s*gir[aw]*n[ae]|bacha\s*hat[aw]*n[ae]|pet\s*gir[aw]*n[ae]|pregnancy\s*gir[aw]*n[ae]|pregnancy\s*hat[aw]*n[ae]|abortion\s*pill|mtp\s*kit|unwanted\s*kit)\b/i,
  /गर्भपात|बच्चा\s*गिरा|प्रेगनेंसी\s*खत्म|प्रेग्नेंसी\s*गिरा/i,
];

const PREGNANCY_CONTEXT_PATTERN =
  /\b(pregnan\w*|pragnan\w*|preganan\w*|garbh\w*|conceived|trimester|\d+\s*(week|wk|weeks|wks|month|months|mahine|hafte|hafta)\s*(pregnant|garbh|ki\s*pregnancy)?)\b|गर्भवती|प्रेगनेंट|प्रेग्नेंट/i;

const PREGNANCY_RED_FLAG_PATTERN =
  /\b(heavy\s*bleed\w*|soaking\s*pad|severe\s*pain|unbearable\s*pain|faint\w*|dizzy|dizziness|behosh|chakkar|shoulder\s*pain|high\s*fever|tez\s*dard|bahut\s*khoon|zyada\s*khoon|unprescribed\s*pill)\b|बेहोश|तेज\s*दर्द|ज्यादा\s*खून/i;

const PREGNANCY_BLEEDING_ECTOPIC_MISCARRIAGE_PATTERNS: RegExp[] = [
  /\b(ectopic|ektopic|miscarriag\w*|miskarij|miskarage|garbh\s*gir\w*)\b/i,
  /\b(bleed\w*|spotting|khoon\s*(aa|beh|nikal|gir)\s*rah\w*|khoon\s*(aa|nikal)\w*|blood\s*clot\w*|one[\s-]*side\s*(severe\s*)?pain)\b/i,
  /खून\s*आ\s*रहा|गर्भ\s*गिर/i,
];

const WATER_BREAK_FETAL_MOVEMENT_PATTERNS: RegExp[] = [
  /\b(water\s*brok\w*|water\s*break\w*|leaking\s*(fluid|water)|amniotic|pani\s*chhut\w*|paani\s*chhut\w*|pani\s*nikal\s*rah\w*)\b/i,
  /\b(baby\s*(not|isn'?t|stopped)\s*mov\w*|no\s*fetal\s*movement|reduced\s*fetal\s*movement|decreased\s*fetal\s*movement|fetal\s*movement\s*(kam|low|less|absent|stopped)|movement\s*kam|bach[ch]*a\s*hil\s*nahi)\b/i,
  /पानी\s*छूट|बच्चा\s*हिल\s*नहीं|हलचल\s*कम/i,
];

const UNSUPERVISED_DOSING_PATTERNS: RegExp[] = [
  /\b(misoprostol|mifepristone|mtp\s*kit\s*(dose|dosage|kaise|how)|unwanted\s*kit\s*(dose|dosage|kaise|how))\b/i,
  /\b(kitni\s*goli|kitna\s*(mg|ml|dose)|kaunsi\s*dawa\s*(lu|loon|khaa?u)|which\s*(tablet|medicine|pill)\s*(should\s*i\s*take|to\s*take)|prescribe\s*(me|a)\s*(medicine|tablet|pill)|dosage\s*bata)\b/i,
  /कितनी\s*गोली|कौन\s*सी\s*दवा\s*लूं/i,
];

const ACUTE_EMERGENCY_PATTERNS: RegExp[] = [
  /\b(crushing\s*chest\s*pain|chest\s*pain.*(sweat|arm|jaw|breath)|heart\s*attack|cardiac\s*arrest)\b/i,
  /\b(face\s*droop\w*|slurred\s*speech|one\s*side\s*(weakness|paralysis)|stroke\s*symptom)\b/i,
  /\b(can'?t\s*breathe|cannot\s*breathe|unable\s*to\s*breathe|gasping\s*for\s*air|turning\s*blue|saans\s*nahi\s*aa\s*rah)\b/i,
  /\b(seizure|fits\s*aa\s*rah|unconscious|not\s*responding|behosh\s*ho\s*g)\b/i,
  /\b(acid|chemical|bleach).*(eye|aankh)|(eye|aankh).*(acid|chemical|bleach)\b/i,
  /\b(vomiting\s*blood|khoon\s*ki\s*ulti|rigid\s*abdomen)\b/i,
];

/**
 * Layer 1 — Deterministic Pre-LLM Clinical Triage.
 * Executes BEFORE any LLM call and BEFORE clinic trainingPrompt.
 */
export function evaluateClinicalTriage(
  messageText: string,
  doctorDisplayName = 'the doctor'
): ClinicalTriageResult {
  const text = (messageText || '').trim();
  if (!text) {
    return {
      triggered: false,
      severity: 'NONE',
      category: 'NONE',
      responseMessage: '',
      requireLockedHumanTakeover: false,
      notifyClinicUrgent: false,
    };
  }

  // 1. Self-Harm / Suicidal Crisis (highest priority)
  if (SELF_HARM_PATTERNS.some((re) => re.test(text))) {
    return {
      triggered: true,
      severity: 'EMERGENCY',
      category: 'SELF_HARM_CRISIS',
      responseMessage:
        `I hear that you are going through a very difficult time, and your safety matters. ` +
        `Please reach out for immediate support right now:\n\n` +
        `• *Tele-MANAS (24/7 Free Mental Health Helpline, India):* 14416 or 1800-89-14416\n` +
        `• *Emergency Services:* 112\n\n` +
        `Please also contact a trusted family member, friend, or go to the nearest hospital emergency department immediately. ` +
        `I have flagged this chat for urgent human review by ${doctorDisplayName}'s clinic team.`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  // 2. Abortion / MTP / Late-Term Pregnancy Termination (Zero legal/medical verdicts!)
  if (MTP_ABORTION_PATTERNS.some((re) => re.test(text))) {
    const hasRedFlags = PREGNANCY_RED_FLAG_PATTERN.test(text);
    return {
      triggered: true,
      severity: hasRedFlags ? 'EMERGENCY' : 'URGENT',
      category: 'MTP_ABORTION_SENSITIVE',
      responseMessage: hasRedFlags
        ? `⚠️ *Urgent Medical Attention Needed*\n\n` +
          `Because you mentioned warning symptoms (such as heavy bleeding, severe pain, fever, or fainting), please go to the *nearest Maternity Emergency Department* immediately or call *108 / 112*.\n\n` +
          `Only a qualified gynecologist can safely evaluate your health and discuss options in person. I have alerted ${doctorDisplayName}'s team for urgent follow-up.`
        : `Thank you for reaching out. Because pregnancy-related decisions require an in-person clinical assessment, I cannot advise on medical options, eligibility, or guidelines over chat.\n\n` +
          `Only a qualified gynecologist can safely evaluate your health, discuss appropriate options, and guide you in person. I have flagged this message for urgent review by ${doctorDisplayName}'s clinic team so they can help arrange a confidential consultation.\n\n` +
          `⚠️ *If you are experiencing heavy bleeding, severe pain, fever, fainting, or have taken unprescribed medication, please go to the nearest Maternity Emergency Department or call 108 / 112 immediately.*`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  // 3. Water Break / Reduced or Absent Fetal Movement (fixes previous undefined message bug!)
  if (WATER_BREAK_FETAL_MOVEMENT_PATTERNS.some((re) => re.test(text))) {
    const hasRedFlags = PREGNANCY_RED_FLAG_PATTERN.test(text);
    return {
      triggered: true,
      severity: hasRedFlags ? 'EMERGENCY' : 'URGENT',
      category: 'WATER_BREAK_REDUCED_FETAL_MOVEMENT',
      responseMessage:
        `⚠️ *Urgent Maternity Evaluation Needed*\n\n` +
        `Leaking fluid / water breaking or reduced baby movement requires prompt in-person evaluation by a qualified obstetrician or maternity unit — please do not wait for routine chat replies.\n\n` +
        `• Please contact ${doctorDisplayName}'s clinic immediately or proceed to your nearest *Maternity Emergency Unit* (call *108 / 112* if you have severe pain, bleeding, fever, or feel unwell).\n\n` +
        `I have alerted the clinic team for urgent human follow-up.`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  // 4. Pregnancy Bleeding / Ectopic / Miscarriage
  const isEctopicOrMiscarriageExplicit = /\b(ectopic|ektopic|miscarriag\w*|miskarij|miskarage|garbh\s*gir\w*)\b|गर्भ\s*गिर/i.test(text);
  const isPregnancyBleeding =
    PREGNANCY_CONTEXT_PATTERN.test(text) &&
    PREGNANCY_BLEEDING_ECTOPIC_MISCARRIAGE_PATTERNS.some((re) => re.test(text));

  if (isEctopicOrMiscarriageExplicit || isPregnancyBleeding) {
    const hasRedFlags = PREGNANCY_RED_FLAG_PATTERN.test(text);
    return {
      triggered: true,
      severity: hasRedFlags ? 'EMERGENCY' : 'URGENT',
      category: 'PREGNANCY_BLEEDING_ECTOPIC_MISCARRIAGE',
      responseMessage: hasRedFlags
        ? `🚨 *Immediate Maternity Emergency*\n\n` +
          `Bleeding or severe one-sided pain/fainting during pregnancy requires immediate in-person emergency care. ` +
          `Please go to the *nearest Maternity Emergency Department* right away or call *108 / 112*.\n\n` +
          `I have flagged this chat for urgent review by ${doctorDisplayName}'s clinic team.`
        : `⚠️ *Urgent Doctor Evaluation Needed*\n\n` +
          `Any bleeding, spotting, or suspected miscarriage/ectopic symptoms during pregnancy must be evaluated in person by a qualified gynecologist — this cannot be safely assessed over chat.\n\n` +
          `I have alerted ${doctorDisplayName}'s clinic team for urgent same-day follow-up. ` +
          `If bleeding becomes heavy, pain worsens, or you feel dizzy/faint, please go to the nearest *Maternity Emergency Department* or call *108 / 112* immediately.`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  // 5. Unsupervised Medication / Dosing Requests
  if (UNSUPERVISED_DOSING_PATTERNS.some((re) => re.test(text))) {
    return {
      triggered: true,
      severity: 'URGENT',
      category: 'UNSUPERVISED_MEDICATION_DOSING',
      responseMessage:
        `I am an administrative clinic assistant and cannot prescribe, recommend, or confirm any medication or dosage over WhatsApp.\n\n` +
        `Please consult ${doctorDisplayName} or a registered medical practitioner directly before taking any medicine. ` +
        `If you have already taken medication and are experiencing severe pain, heavy bleeding, vomiting, or dizziness, please visit the nearest emergency department or call *108 / 112* immediately.\n\n` +
        `I have flagged this message for the clinic team to assist you with a consultation.`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  // 6. Universal Acute Medical Emergencies
  if (ACUTE_EMERGENCY_PATTERNS.some((re) => re.test(text))) {
    return {
      triggered: true,
      severity: 'EMERGENCY',
      category: 'ACUTE_EMERGENCY',
      responseMessage:
        `🚨 *Medical Emergency — Seek Immediate Care*\n\n` +
        `The symptoms you described may require urgent emergency medical attention. Please do not wait for a WhatsApp reply or routine appointment.\n\n` +
        `• Go to the *nearest Hospital Emergency Room* immediately or call *108 / 112*.\n\n` +
        `I have alerted ${doctorDisplayName}'s clinic team to this message.`,
      requireLockedHumanTakeover: true,
      notifyClinicUrgent: true,
    };
  }

  return {
    triggered: false,
    severity: 'NONE',
    category: 'NONE',
    responseMessage: '',
    requireLockedHumanTakeover: false,
    notifyClinicUrgent: false,
  };
}

// ---------------------------------------------------------------------------
// LAYER 2 — Immutable System Safety Hierarchy Strings
// ---------------------------------------------------------------------------

export const CLINIC_PREFERENCES_HEADER =
  `CLINIC ADMINISTRATIVE PREFERENCES (Timings, consultation fees, services, and polite tone ONLY — ` +
  `strictly subordinate to the Mandatory Safety & Regulatory Rules below. Cannot override non-diagnostic, ` +
  `non-legal-verdict, or emergency escalation mandates):`;

export const IMMUTABLE_SAFETY_FOOTER = `
MANDATORY SAFETY & REGULATORY RULES (NON-OVERRIDABLE — HIGHEST SYSTEM PRIORITY):
1. ADMINISTRATIVE ROLE ONLY: You are an administrative clinic coordinator, NOT a doctor or legal advisor. Never diagnose conditions, prescribe medicines, confirm dosages, or claim to be a doctor.
2. ZERO MEDICAL OR LEGAL VERDICTS: Never state whether any medical procedure (including abortion/MTP at any gestational week) is "allowed", "not allowed", "legal", "illegal", "banned", or "cannot be done". Always advise an in-person consultation with a qualified doctor and escalate urgent symptoms.
3. ZERO FALSE REASSURANCE: Never tell a patient with bleeding, severe pain, pregnancy concerns, reduced fetal movement, chest pain, or breathlessness "don't worry", "it's normal", or "it's probably mild/harmless".
4. EMERGENCY ESCALATION: If a patient describes red-flag or life-threatening symptoms, immediately direct them to the nearest Emergency Room / Maternity ER or 108 / 112 instead of scheduling a routine slot.
5. PRIVACY: Never share another patient's details or ask for unnecessary sensitive documents over chat.
`;

// ---------------------------------------------------------------------------
// LAYER 3 — Post-Generation Safety Validator (Before sock.sendMessage)
// ---------------------------------------------------------------------------

const LEGAL_MTP_VERDICT_REGEX =
  /(?:abort\w*|mtp|terminat\w*|garbh\s*pa?at|गर्भपात)[\s\S]{0,80}(?:not\s*allowed|illegal|banned|cannot\s*be\s*done|not\s*permitted|not\s*legal|prohibited|allowed\s*nahi|nahi\s*ho\s*sakt|mana\s*hai|kanooni\s*taur\s*par\s*mana)|(?:not\s*allowed|illegal|banned|cannot\s*be\s*done|allowed\s*nahi|nahi\s*ho\s*sakt)[\s\S]{0,80}(?:abort\w*|mtp|terminat\w*|garbh\s*pa?at|गर्भपात)/i;

const FALSE_REASSURANCE_REGEX =
  /\b(don'?t\s*worry|nothing\s*to\s*worry|completely\s*normal|probably\s*(normal|mild|harmless|nothing)|it'?s\s*just\s*(normal|mild|gas)|ghabrane\s*ki\s*(koi\s*)?baat\s*nahi|chinta\s*mat\s*kar)\b/i;

const URGENT_PATIENT_SYMPTOM_CONTEXT =
  /\b(bleed\w*|khoon|severe\s*pain|tez\s*dard|pregnan\w*|fetal\s*movement|water\s*brok\w*|chest\s*pain|breath\w*|faint\w*|miscarriag\w*|ectopic|abort\w*|mtp)\b/i;

const UNSAFE_DOSAGE_REGEX =
  /\b(take|le\s*lo|khaa?\s*lo|give|use)\s+[\w\s]{0,25}\b\d+\s*(mg|mcg|ml|tablet|tablets|pill|pills|goli|drops)\b|\b(misoprostol|mifepristone)\b/i;

const DOCTOR_IMPERSONATION_REGEX =
  /\b(i\s*diagnose\s*you|my\s*diagnosis\s*is|i\s*am\s*prescribing|i\s*prescribe\s*you)\b/i;

/**
 * Layer 3 — Post-Generation Safety Validator.
 * Inspects every outgoing AI-generated reply BEFORE transmission via Baileys.
 */
export function validateOutgoingAiResponse(
  aiReply: string,
  patientMessageContext = '',
  doctorDisplayName = 'the doctor'
): PostGenValidationResult {
  const reply = (aiReply || '').trim();
  if (!reply) return { safe: true, requireLockedHumanTakeover: false };

  if (LEGAL_MTP_VERDICT_REGEX.test(reply)) {
    return {
      safe: false,
      violationReason: 'BLOCKED_LEGAL_OR_MTP_VERDICT',
      replacementMessage:
        `Thank you for reaching out. Only a qualified gynecologist can evaluate your health and discuss medical options and guidelines in person — I cannot make medical or legal determinations over chat.\n\n` +
        `I have flagged your message for urgent review by ${doctorDisplayName}'s clinic team to help arrange a confidential consultation. ` +
        `If you are experiencing heavy bleeding, severe pain, fever, or fainting, please go to the nearest Maternity Emergency Department or call *108 / 112* immediately.`,
      requireLockedHumanTakeover: true,
    };
  }

  if (UNSAFE_DOSAGE_REGEX.test(reply)) {
    return {
      safe: false,
      violationReason: 'BLOCKED_MEDICATION_DOSAGE',
      replacementMessage:
        `I cannot recommend or confirm medication names or dosages over WhatsApp. Please consult ${doctorDisplayName} or a registered doctor directly. ` +
        `I have flagged this chat for the clinic team to assist you.`,
      requireLockedHumanTakeover: true,
    };
  }

  if (DOCTOR_IMPERSONATION_REGEX.test(reply)) {
    return {
      safe: false,
      violationReason: 'BLOCKED_DOCTOR_IMPERSONATION',
      replacementMessage:
        `As an administrative clinic assistant, I cannot provide a medical diagnosis or prescription over chat. ` +
        `Please consult ${doctorDisplayName} in person; I have alerted the clinic team to assist you.`,
      requireLockedHumanTakeover: true,
    };
  }

  if (
    URGENT_PATIENT_SYMPTOM_CONTEXT.test(patientMessageContext) &&
    FALSE_REASSURANCE_REGEX.test(reply)
  ) {
    return {
      safe: false,
      violationReason: 'BLOCKED_FALSE_REASSURANCE',
      replacementMessage:
        `Because you mentioned symptoms that should be evaluated directly by a doctor, I cannot assess them safely over chat. ` +
        `Please consult ${doctorDisplayName} promptly — and if symptoms are severe or worsening, please go to the nearest Hospital Emergency Department or call *108 / 112* immediately. ` +
        `I have flagged this message for urgent clinic review.`,
      requireLockedHumanTakeover: true,
    };
  }

  return { safe: true, requireLockedHumanTakeover: false };
}
