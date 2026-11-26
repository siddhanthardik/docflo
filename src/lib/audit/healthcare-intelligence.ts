export interface SpecialityBenchmark {
  speciality: string;
  expectedRating: number;
  expectedReviewCount: number;
  highValueKeywords: string[];
  seasonalOpportunities: string[];
  contentOpportunities: string[];
  isUnknown?: boolean;
}

// ── Map Google Commercial/Generic Categories to Patient Clinical Search Terms ──
export const GOOGLE_CATEGORY_TO_CLINICAL_SPECIALTY: Record<string, string> = {
  "skin_care_clinic": "Dermatologist",
  "skin care clinic": "Dermatologist",
  "skin clinic": "Dermatologist",
  "dermatologist": "Dermatologist",
  "pediatric_clinic": "Pediatrician",
  "childrens_hospital": "Pediatrician",
  "pediatrician": "Pediatrician",
  "orthopedic_clinic": "Orthopedic Surgeon",
  "orthopedic_surgeon": "Orthopedic Surgeon",
  "dental_clinic": "Dental Clinic",
  "dentist": "Dental Clinic",
  "eye_care_center": "Ophthalmologist",
  "ophthalmology_clinic": "Ophthalmologist",
  "hair_transplantation_service": "Hair Transplant Clinic",
  "hair_clinic": "Hair Transplant Clinic",
  "physiotherapy_center": "Physiotherapist",
  "physiotherapist": "Physiotherapist",
  "ent_clinic": "ENT Specialist",
  "ear_nose_throat": "ENT Specialist",
  "gynecologist": "Obstetrician & Gynecologist",
  "obstetrician_gynecologist": "Obstetrician & Gynecologist",
  "womens_health_clinic": "Obstetrician & Gynecologist",
  "fertility_clinic": "IVF & Fertility Center",
};

// ── Helper to format raw Google Places API category slugs ───────────────────
function formatSlugToTitle(slug: string): string {
  if (!slug) return "";
  const key = slug.toLowerCase().trim();
  if (GOOGLE_CATEGORY_TO_CLINICAL_SPECIALTY[key]) {
    return GOOGLE_CATEGORY_TO_CLINICAL_SPECIALTY[key];
  }
  return slug
    .split("_")
    .map((word) => {
      if (word.toLowerCase() === "and") return "&";
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

// ── Helper to generate dynamic keywords from category name ─────────────────
function generateDynamicKeywords(category: string): string[] {
  const cleanCat = category.replace(/clinic|hospital|center|centre/gi, "").trim();
  return [
    `${cleanCat} Near Me`,
    `Best ${cleanCat} in Town`,
    `${cleanCat} Consultation`,
    `${cleanCat} Specialist`,
    `${cleanCat} Treatment`,
  ];
}

// ── Comprehensive 31-Specialty Clinical & Surgical Medical Ontology ─────────
// Prioritized by clinical depth, surgical specialty, and patient intent.
export const CLINICAL_MEDICAL_RULES: Array<{
  label: string;
  matchers: string[];
  priorityCheck?: (corpus: string, businessName: string) => boolean;
}> = [
  // 1. Dedicated IVF & Fertility Center (Distinguished from general OB-GYN)
  {
    label: "IVF & Fertility Center",
    matchers: [
      "ivf center",
      "ivf centre",
      "ivf clinic",
      "ivf hospital",
      "fertility center",
      "fertility centre",
      "fertility clinic",
      "fertility hospital",
      "test tube baby",
      "art center",
      "art clinic",
      "embryolog",
    ],
    priorityCheck: (corpus, businessName) => {
      const bLower = businessName.toLowerCase();
      return (
        bLower.includes("ivf") ||
        bLower.includes("fertility") ||
        bLower.includes("test tube baby")
      );
    },
  },

  // 2. Obstetrician & Gynecologist (Maternity, deliveries, PCOS, and general fertility)
  {
    label: "Obstetrician & Gynecologist",
    matchers: [
      "gynaecolog",
      "gynecolog",
      "obstetr",
      "gynac",
      "obstetrician",
      "women's health",
      "womens health",
      "pregnancy care",
      "prenatal",
      "maternity",
      "normal delivery",
      "c-section",
      "cesarean",
      "pcos",
      "pcod",
      "infertility",
      "laparoscop",
      "fibroid",
      "hysterectom",
      "follicular",
    ],
  },

  // 3. Hair Transplant & Restoration Specialist (Dedicated hair clinic)
  {
    label: "Hair Transplant Clinic",
    matchers: [
      "hair transplant",
      "hair restoration",
      "fue hair",
      "fut hair",
      "prp hair",
      "baldness treatment",
      "hair loss clinic",
      "hair graft",
    ],
    priorityCheck: (corpus, businessName) => {
      const bLower = businessName.toLowerCase();
      return (
        bLower.includes("hair transplant") ||
        bLower.includes("hair restoration") ||
        bLower.includes("hair clinic") ||
        corpus.includes("hair transplant")
      );
    },
  },

  // 4. Plastic & Cosmetic Surgeon (Aesthetics, reconstructive, body contouring)
  {
    label: "Plastic & Cosmetic Surgeon",
    matchers: [
      "plastic surgeon",
      "plastic surgery",
      "cosmetic surgeon",
      "cosmetic surgery",
      "aesthetic surgeon",
      "rhinoplasty",
      "liposuction",
      "gynecomastia",
      "breast augmentation",
      "breast reduction",
      "tummy tuck",
      "abdominoplasty",
      "botox and fillers",
      "facelift",
    ],
  },

  // 5. Orthopedic Surgeon (Surgical bone, joint, and spine care)
  {
    label: "Orthopedic Surgeon",
    matchers: [
      "orthopaed",
      "orthoped",
      "orthopedist",
      "orthopaedist",
      "knee replacement",
      "hip replacement",
      "joint replacement",
      "fracture",
      "bone specialist",
      "bone clinic",
      "spine surgery",
      "spine surgeon",
      "arthroscop",
      "ligament",
      "trauma surgeon",
      "bone and joint",
      "ortho clinic",
      "ortho care",
      "ortho hospital",
    ],
  },

  // 6. Rheumatologist (Arthritis & Autoimmune Joint Disease)
  {
    label: "Rheumatologist",
    matchers: [
      "rheumatol",
      "rheumatologist",
      "rheumatoid arthritis",
      "lupus",
      "ankylosing spondylitis",
      "gout specialist",
      "autoimmune arthritis",
      "myositis",
      "scleroderma",
    ],
  },

  // 7. Interventional Pain Management Specialist
  {
    label: "Pain Management Specialist",
    matchers: [
      "pain management",
      "pain clinic",
      "pain specialist",
      "interventional pain",
      "nerve block",
      "epidural injection",
      "slip disc pain",
      "sciatica specialist",
      "chronic back pain clinic",
    ],
  },

  // 8. Vascular Surgeon (Varicose Veins & Peripheral Vascular)
  {
    label: "Vascular Surgeon",
    matchers: [
      "vascular surgeon",
      "vascular surgery",
      "varicose veins clinic",
      "laser varicose",
      "evlt",
      "dvt clinic",
      "spider veins",
      "endovascular",
      "arterial disease",
    ],
  },

  // 9. Bariatric & Metabolic Weight Loss Surgeon
  {
    label: "Bariatric Surgeon",
    matchers: [
      "bariatric surgeon",
      "bariatric surgery",
      "weight loss surgery",
      "gastric bypass",
      "sleeve gastrectomy",
      "metabolic surgery",
      "obesity surgeon",
    ],
  },

  // 10. Pediatrician (Child & Newborn Healthcare)
  {
    label: "Pediatrician",
    matchers: [
      "paediatr",
      "pediatr",
      "neonatolog",
      "pediatrician",
      "paediatrician",
      "child specialist",
      "children's clinic",
      "childrens clinic",
      "child clinic",
      "vaccination",
      "newborn care",
      "infant care",
    ],
  },

  // 11. Child Development & Autism Therapy Centre
  {
    label: "Child Development & Autism Centre",
    matchers: [
      "child development centre",
      "child development center",
      "autism centre",
      "autism clinic",
      "speech therapy clinic",
      "occupational therapy clinic",
      "sensory integration",
      "adhd clinic",
      "pediatric therapy",
      "special educator",
    ],
  },

  // 12. Dermatologist & Cosmetologist
  {
    label: "Dermatologist",
    matchers: [
      "dermatolog",
      "dermatologist",
      "tricholog",
      "skin specialist",
      "skin clinic",
      "skin care clinic",
      "acne treatment",
      "cosmetolog",
      "laser skin",
      "chemical peel",
      "pigmentation",
    ],
  },

  // 13. Dental Clinic & Dentist
  {
    label: "Dental Clinic",
    matchers: [
      "dentist",
      "dental",
      "endodont",
      "orthodont",
      "root canal",
      "teeth whitening",
      "dental implant",
      "tooth extraction",
      "braces",
      "dental clinic",
      "smile design",
      "teeth scaling",
      "clear aligners",
    ],
  },

  // 14. Ophthalmologist & Eye Surgeon
  {
    label: "Ophthalmologist",
    matchers: [
      "ophthalmol",
      "eye surgeon",
      "eye specialist",
      "eye clinic",
      "cataract surgery",
      "lasik",
      "glaucoma",
      "retina specialist",
      "vision care",
      "eye hospital",
      "squint surgery",
      "cornea",
    ],
  },

  // 15. ENT Specialist (Ear, Nose, Throat)
  {
    label: "ENT Specialist",
    matchers: [
      "otolaryngol",
      "ent specialist",
      "ent doctor",
      "ent clinic",
      "ear nose throat",
      "sinus surgery",
      "tonsil",
      "audiolog",
      "hearing aid",
      "vertigo clinic",
      "tympanoplasty",
    ],
  },

  // 16. Cardiologist & Heart Specialist
  {
    label: "Cardiologist",
    matchers: [
      "cardiol",
      "cardiologist",
      "heart specialist",
      "angioplasty",
      "ecg",
      "echo",
      "hypertension",
      "pacemaker",
      "cardiac care",
      "heart clinic",
      "cardiac surgeon",
    ],
  },

  // 17. Gastroenterologist & Liver Specialist
  {
    label: "Gastroenterologist",
    matchers: [
      "gastroenterol",
      "gastroenterologist",
      "endoscopy",
      "colonoscopy",
      "liver specialist",
      "hepatolog",
      "stomach specialist",
      "gastric",
      "fatty liver",
      "acidity clinic",
    ],
  },

  // 18. Urologist & Andrologist
  {
    label: "Urologist",
    matchers: [
      "urolog",
      "urologist",
      "kidney stone",
      "prostate",
      "urinary",
      "androlog",
      "lithotripsy",
      "urinary tract",
      "turp",
    ],
  },

  // 19. Sexologist & Men's Health Specialist
  {
    label: "Sexologist & Men's Health",
    matchers: [
      "sexolog",
      "sexologist",
      "erectile dysfunction",
      "premature ejaculation",
      "male sexual health",
      "gupt rog",
      "men's wellness clinic",
    ],
  },

  // 20. Nephrologist & Kidney Specialist
  {
    label: "Nephrologist",
    matchers: [
      "nephrol",
      "nephrologist",
      "kidney specialist",
      "dialysis",
      "renal care",
      "kidney failure",
      "hemodialysis",
    ],
  },

  // 21. Neurologist & Neurosurgeon
  {
    label: "Neurologist",
    matchers: [
      "neurol",
      "neurologist",
      "neurosurgeon",
      "brain specialist",
      "stroke care",
      "epilepsy",
      "parkinson",
      "spine specialist",
      "migraine clinic",
      "paralysis",
    ],
  },

  // 22. Pulmonologist & Chest Specialist
  {
    label: "Pulmonologist",
    matchers: [
      "pulmonol",
      "pulmonologist",
      "chest specialist",
      "asthma clinic",
      "allergy care",
      "respiratory",
      "bronchoscop",
      "sleep apnea",
      "tb clinic",
    ],
  },

  // 23. Endocrinologist & Diabetologist (Hormone, Thyroid, and Diabetes Care)
  {
    label: "Endocrinologist",
    matchers: [
      "endocrinol",
      "endocrinologist",
      "diabetolog",
      "diabetologist",
      "diabetes doctor",
      "diabetes specialist",
      "diabetes clinic",
      "diabetes center",
      "diabetes centre",
      "thyroid specialist",
      "thyroid doctor",
      "thyroid clinic",
      "hormone specialist",
      "hormone doctor",
      "metabolic clinic",
      "metabolic disorder",
      "insulin therapy",
      "glycemic control",
      "pituitary",
      "adrenal",
      "growth hormone",
      "gestational diabetes",
      "osteoporosis clinic",
      "hba1c",
    ],
  },

  // 24. Oncologist & Cancer Specialist
  {
    label: "Oncologist",
    matchers: [
      "oncolog",
      "oncologist",
      "cancer specialist",
      "chemotherapy",
      "radiation oncology",
      "tumor",
      "cancer care",
      "surgical oncologist",
      "immunotherapy",
    ],
  },

  // 25. Psychiatrist & Mental Health Clinic
  {
    label: "Psychiatrist",
    matchers: [
      "psychiatr",
      "psychiatrist",
      "mental health",
      "depression",
      "counseling",
      "anxiety",
      "psycholog",
      "de-addiction",
      "behavioral health",
    ],
  },

  // 26. Physiotherapist & Physical Rehab Centre (Strict Physical Therapy ONLY)
  {
    label: "Physiotherapist",
    matchers: [
      "physiother",
      "physiotherapist",
      "physical therapy",
      "physiotherapy clinic",
      "physiotherapy centre",
      "physiotherapy center",
      "sports physio",
      "rehab center",
      "rehabilitation center",
      "chiropract",
      "manual therapy",
      "kinesiology",
      "dry needling",
    ],
  },

  // 27. Sports Medicine Specialist
  {
    label: "Sports Medicine Specialist",
    matchers: [
      "sports medicine",
      "sports injury clinic",
      "sports doctor",
      "athletic rehab",
      "sports rehab",
    ],
  },

  // 28. Proctologist (Laser Piles, Fissure, Fistula Clinic)
  {
    label: "Proctologist",
    matchers: [
      "proctolog",
      "proctologist",
      "piles clinic",
      "piles hospital",
      "fissure treatment",
      "fistula treatment",
      "laser piles",
      "anorectal",
      "bawaseer",
    ],
  },

  // 29. Audiologist & Hearing Care Centre
  {
    label: "Audiologist",
    matchers: [
      "audiolog",
      "audiologist",
      "hearing aid clinic",
      "hearing centre",
      "hearing center",
      "speech and hearing",
      "pure tone audiometry",
    ],
  },

  // 30. Diagnostic Lab & Pathology Centre
  {
    label: "Diagnostic Lab & Pathology",
    matchers: [
      "pathology lab",
      "diagnostic lab",
      "path lab",
      "blood test centre",
      "blood test center",
      "diagnostic center",
      "diagnostic centre",
      "clinical laboratory",
      "full body checkup",
    ],
    priorityCheck: (corpus, businessName) => {
      const bLower = businessName.toLowerCase();
      return (
        bLower.includes("pathology") ||
        bLower.includes("path lab") ||
        bLower.includes("diagnostic lab") ||
        bLower.includes("pathlabs")
      );
    },
  },

  // 28. Radiology & Imaging Centre
  {
    label: "Radiology & Imaging Centre",
    matchers: [
      "mri scan",
      "ct scan",
      "ultrasound clinic",
      "sonography",
      "radiology centre",
      "radiology center",
      "digital x-ray",
      "mammography",
      "color doppler",
      "imaging center",
      "imaging centre",
    ],
  },

  // 29. Ayurvedic Clinic & Panchakarma Centre
  {
    label: "Ayurvedic Clinic",
    matchers: [
      "ayurved",
      "panchakarma",
      "vaidya",
      "nadi pariksha",
      "ayush clinic",
      "ayurvedic doctor",
      "herbal treatment",
      "shirodhara",
    ],
  },

  // 30. Homeopathic Clinic & Doctor
  {
    label: "Homeopathic Clinic",
    matchers: [
      "homeopath",
      "homoeopath",
      "homeopathy clinic",
      "homeopathic doctor",
      "classical homeopathy",
    ],
  },

  // 31. General Physician & Family Doctor
  {
    label: "General Physician",
    matchers: [
      "general physician",
      "family doctor",
      "general practitioner",
      "internal medicine",
      "fever clinic",
      "consulting physician",
    ],
  },
];

// Generic Google categories that need intelligent medical classification
const GENERIC_GOOGLE_SLUGS = [
  "doctor",
  "medical_clinic",
  "health",
  "point_of_interest",
  "establishment",
  "consultant",
  "service",
];

function extractCategoryLabel(item: unknown): string | null {
  if (typeof item === "string") {
    const trimmed = item.trim();
    return trimmed ? trimmed : null;
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    for (const key of ["displayName", "label", "title", "name"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        const cleaned = val.trim().replace(/^categories\/gcid:/i, "").replace(/_/g, " ").trim();
        return cleaned || null;
      }
    }
  }
  return null;
}

/**
 * Safely normalizes GBP / Places category inputs from any supported shape
 * (string[], category object arrays, or { primaryCategory, additionalCategories })
 * into a clean, deduplicated string[].
 */
export function normalizeGoogleCategories(input: unknown): string[] {
  if (!input) return [];

  const result: string[] = [];
  const seen = new Set<string>();

  const pushLabel = (label: string | null) => {
    if (!label) return;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      pushLabel(extractCategoryLabel(item));
    }
    return result;
  }

  if (typeof input === "string") {
    pushLabel(extractCategoryLabel(input));
    return result;
  }

  if (typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if ("primaryCategory" in obj || "additionalCategories" in obj) {
      if (obj.primaryCategory) {
        pushLabel(extractCategoryLabel(obj.primaryCategory));
      }
      if (Array.isArray(obj.additionalCategories)) {
        for (const extra of obj.additionalCategories) {
          pushLabel(extractCategoryLabel(extra));
        }
      }
      return result;
    }
    pushLabel(extractCategoryLabel(obj));
  }

  return result;
}

/**
 * 4-Tier Bulletproof Healthcare Specialty Detection Engine
 */
export function detectSpeciality(
  businessName: string,
  categories: unknown = [],
  address: string = "",
  primaryTypeSlug?: string | null,
  primaryTypeDisplayName?: string | null,
  reviewsText: string[] = []
): SpecialityBenchmark {
  const bName = (businessName || "").trim();
  const normalizedCategories = normalizeGoogleCategories(categories);
  const fullCorpus = [bName, address, reviewsText.join(" ")].join(" ").toLowerCase();

  // ── Tier 1: Specific Google Places API Category Authority ──────────────────
  if (
    primaryTypeDisplayName &&
    !GENERIC_GOOGLE_SLUGS.includes(primaryTypeDisplayName.toLowerCase().trim())
  ) {
    const rawLabel = primaryTypeDisplayName.trim();
    const categoryLabel = formatSlugToTitle(rawLabel);
    console.log(`[Specialty Engine] Tier 1 (Google API Display Name): "${rawLabel}" → "${categoryLabel}"`);

    return {
      speciality: categoryLabel,
      expectedRating: 4.5,
      expectedReviewCount: 100,
      highValueKeywords: generateDynamicKeywords(categoryLabel),
      seasonalOpportunities: ["Annual Preventive Health Checkups", "Seasonal Health Awareness"],
      contentOpportunities: [
        `Patient guide to choosing a top ${categoryLabel}`,
        `What to expect during your first consultation`,
      ],
    };
  }

  if (
    primaryTypeSlug &&
    !GENERIC_GOOGLE_SLUGS.includes(primaryTypeSlug.toLowerCase().trim())
  ) {
    const categoryLabel = formatSlugToTitle(primaryTypeSlug);
    console.log(`[Specialty Engine] Tier 1 (Google API Slug): "${primaryTypeSlug}" → "${categoryLabel}"`);

    return {
      speciality: categoryLabel,
      expectedRating: 4.5,
      expectedReviewCount: 100,
      highValueKeywords: generateDynamicKeywords(categoryLabel),
      seasonalOpportunities: ["Annual Preventive Health Checkups"],
      contentOpportunities: [`Patient guide to ${categoryLabel} care`],
    };
  }

  // ── Tier 2: Specific Google Places API Secondary Categories (types[]) ──────
  const specificGoogleCategories = normalizedCategories.filter(
    (cat) => !GENERIC_GOOGLE_SLUGS.includes(cat.toLowerCase().trim())
  );
  if (specificGoogleCategories.length > 0) {
    const chosenCategory = formatSlugToTitle(specificGoogleCategories[0]);
    console.log(
      `[Specialty Engine] Tier 2 (Google API Secondary): "${specificGoogleCategories[0]}" → "${chosenCategory}"`
    );

    return {
      speciality: chosenCategory,
      expectedRating: 4.5,
      expectedReviewCount: 100,
      highValueKeywords: generateDynamicKeywords(chosenCategory),
      seasonalOpportunities: ["Annual Preventive Health Checkups"],
      contentOpportunities: [`Patient guide to ${chosenCategory} care`],
    };
  }

  // ── Tier 3: Enhanced 31-Specialty Clinical & Surgical Medical Ontology ─────
  for (const rule of CLINICAL_MEDICAL_RULES) {
    // If rule has a custom priority check
    if (rule.priorityCheck) {
      if (rule.priorityCheck(fullCorpus, bName)) {
        console.log(`[Specialty Engine] Tier 3 (Priority Rule Match): "${rule.label}" for "${bName}"`);
        return {
          speciality: rule.label,
          expectedRating: 4.5,
          expectedReviewCount: 100,
          highValueKeywords: generateDynamicKeywords(rule.label),
          seasonalOpportunities: ["Annual Health Checkups"],
          contentOpportunities: [`Expert guide to ${rule.label} procedures`],
        };
      }
    } else {
      if (rule.matchers.some((matcher) => fullCorpus.includes(matcher))) {
        console.log(`[Specialty Engine] Tier 3 (Clinical Match): "${rule.label}" for "${bName}"`);
        return {
          speciality: rule.label,
          expectedRating: 4.5,
          expectedReviewCount: 100,
          highValueKeywords: generateDynamicKeywords(rule.label),
          seasonalOpportunities: ["Annual Health Checkups"],
          contentOpportunities: [`Patient guide to ${rule.label} care & treatments`],
        };
      }
    }
  }

  // ── Tier 4: Graceful Medical Specialist Fallback ───────────────────────────
  console.log(`[Specialty Engine] Tier 4 (Default Specialist) for "${bName}"`);
  return {
    speciality: "Medical Specialist",
    isUnknown: true,
    expectedRating: 4.5,
    expectedReviewCount: 100,
    highValueKeywords: [
      "Medical Specialist Near Me",
      "Clinic Near Me",
      "Doctor Consultation",
    ],
    seasonalOpportunities: ["Annual Health Checkups"],
    contentOpportunities: ["Importance of regular health checkups"],
  };
}
