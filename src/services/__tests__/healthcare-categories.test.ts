import { describe, it, expect } from "vitest";
import { detectSpeciality, normalizeGoogleCategories } from "@/lib/audit/healthcare-intelligence";

describe("GBP Categories Normalization & Specialty Detection Hotfix", () => {
  it("normalizes array-form string and object categories", () => {
    expect(normalizeGoogleCategories(["doctor", "pediatrician"])).toEqual(["doctor", "pediatrician"]);
    expect(
      normalizeGoogleCategories([
        { displayName: "Pediatrician", name: "categories/gcid:pediatrician" },
        { name: "categories/gcid:medical_clinic" },
      ])
    ).toEqual(["Pediatrician", "medical clinic"]);
  });

  it("normalizes object-form categories with primaryCategory and additionalCategories", () => {
    const gbpCategoriesObj = {
      primaryCategory: { displayName: "Pediatrician", name: "categories/gcid:pediatrician" },
      additionalCategories: [
        { displayName: "Children's hospital", name: "categories/gcid:childrens_hospital" },
        { displayName: "Vaccination center" },
      ],
    };

    expect(normalizeGoogleCategories(gbpCategoriesObj)).toEqual([
      "Pediatrician",
      "Children's hospital",
      "Vaccination center",
    ]);

    const detected = detectSpeciality("Dr. Vinay Kumar Rai", gbpCategoriesObj, "Safdarjung Enclave");
    expect(detected.speciality).toBe("Pediatrician");
  });

  it("considers additionalCategories when primaryCategory is generic or absent", () => {
    const gbpCategoriesObj = {
      primaryCategory: { displayName: "Doctor" },
      additionalCategories: [{ displayName: "Orthopedic surgeon" }],
    };

    const detected = detectSpeciality("Aggarwal Clinic", gbpCategoriesObj, "New Delhi");
    expect(detected.speciality).toBe("Orthopedic surgeon");
  });

  it("handles missing, null, undefined, and unexpected category formats without crashing", () => {
    expect(normalizeGoogleCategories(null)).toEqual([]);
    expect(normalizeGoogleCategories(undefined)).toEqual([]);
    expect(normalizeGoogleCategories(123)).toEqual([]);
    expect(normalizeGoogleCategories(true)).toEqual([]);
    expect(normalizeGoogleCategories({})).toEqual([]);
    expect(normalizeGoogleCategories({ foo: "bar", nested: { baz: 1 } })).toEqual([]);

    expect(detectSpeciality("Generic Clinic", null, "Delhi").speciality).toBe("Medical Specialist");
    expect(detectSpeciality("Generic Clinic", { foo: "bar" }, "Delhi").speciality).toBe("Medical Specialist");
    expect(detectSpeciality("Generic Clinic", undefined, "Delhi").speciality).toBe("Medical Specialist");
  });

  it("preserves existing Tier 1 and Tier 3 specialty detection behavior", () => {
    const tier1 = detectSpeciality("Wanshika Hospital", ["hospital"], "Safdarjung Enclave", null, "Pediatrician");
    expect(tier1.speciality).toBe("Pediatrician");

    const tier3 = detectSpeciality("Smile Dental Clinic", [], "Delhi");
    expect(tier3.speciality).toBe("Dental Clinic");
  });
});
