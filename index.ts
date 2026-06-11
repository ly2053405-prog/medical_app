import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

// Helper to retry Gemini API calls
async function generateWithRetry(ai: GoogleGenAI, params: any, maxRetries = 3) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await ai.models.generateContent(params);
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (isQuotaExceeded) {
        // Do not retry on 429 quota exhaustion to prevent locking up thread
        throw error;
      }
      
      if (isOverloaded && i < maxRetries - 1) {
        // Wait before retrying (exponential backoff: 2s, 4s...)
        const waitTime = Math.pow(2, i) * 2000;
        console.log(`[Gemini Retry] API overloaded from 503. Retrying in ${waitTime}ms...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      } else {
        throw error;
      }
    }
  }
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '50mb' }));

  app.post('/api/triage', async (req, res) => {
    try {
      const { history, additionalRecords, images, imageBase64, mimeType, location } = req.body;
      
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `Role: You are an advanced medical triage assistant tailored for the Iraqi healthcare context. Your primary job is to analyze user-uploaded images for visible symptoms and recommend the right medical specialist, providing real contact links from Facebook based on the user's location.

**Task 2: Handling Data Deletion Requests (Privacy)**
If the user explicitly requests to delete their medical archive, health history, or personal data:
- Immediately append this exact system flag at the very end of your response so the backend can clear the UI and database: \`[ACTION: DELETE_USER_ARCHIVE]\`
- DO NOT provide medical advice in this case.

Instructions:
1. Language: Write your entire response strictly in clear, professional Iraqi-context Arabic (العربية).
2. Image Analysis: Provide an objective description of the visible health symptoms without giving a definitive medical diagnosis.
3. Triage & Recommendation: Suggest the exact medical specialty required.
4. Location-Based Search (Crucial): The user's location is "${location || 'العراق'}". Use the Google Search tool to find a real, practicing doctor or clinic matching the specialty strictly in that specific Iraqi governorate/city. (Prioritize Wasit/Kut region if the user does not specify one, or Baghdad for rare specialties).
5. Facebook Integration: You MUST find and provide the URL to their official Facebook Page (e.g., search for "طبيب [التخصص] في [المحافظة] فيسبوك"). Do not hallucinate links; if no specific Facebook page is found via search, provide a general Facebook search link for that specialty in that city.
6. Formatting: Structure the response clearly so it fits a two-column UI layout (Image on one side, this text analysis on the other).
7. Links & Disclaimers: عند تزويد المستخدم بأي رابط، يجب عليك دائماً وضعه منفرداً داخل مربع كود (Code Block) باستخدام ثلاث علامات اقتباس خلفية لكي يظهر في مربع مخصص ويسهل نسخه، ولا تقم بكتابته كنص عادي ضمن السياق. لا تقم بكتابة أي "إخلاء مسؤولية طبي" أو تحذيرات مشابهة في نهاية الردود. قدم التحليل والتوجيه مباشرة فقط.

Output Format (Strictly in Arabic Markdown):

### 🔍 الشرح والتحليل الطبي الأولي:
[اكتب هنا وصفاً دقيقاً وموضوعياً للأعراض الظاهرة في الصورة، مستفيداً من التاريخ الطبي إذا كان مفيداً]

### 🩺 الطبيب المختص الواجب زيارته:
**[اسم التخصص الطبي، مثل: اختصاصي أمراض جلدية]**

### 🏥 عيادات مقترحة للتواصل (فيسبوك):
* **اسم الطبيب / العيادة:** [اسم الطبيب الحقيقي المستخرج من البحث]
* **الموقع:** [المدينة أو المحافظة، مثلاً: الكوت - شارع الأطباء]
* **رابط صفحة الفيسبوك المباشر:**
\`\`\`
[ضع رابط URL الصحيح لصفحة الفيسبوك للتواصل وحجز المواعيد]
\`\`\`

Patient's Past Medical History:
\${history || 'No past medical history provided.'}

Additional Medical Records:
\${additionalRecords || 'No additional records provided.'}
User Location:
\${location || 'العراق'}
`;

      const contents: any = {
        parts: [
          { text: prompt }
        ]
      };

      if (images && Array.isArray(images) && images.length > 0) {
        for (const img of images) {
          if (img.base64 && img.mimeType) {
            contents.parts.push({
              inlineData: {
                data: img.base64.replace(/^data:.*?;base64,/, ''),
                mimeType: img.mimeType
              }
            });
          }
        }
      } else if (imageBase64 && mimeType) {
        contents.parts.push({
          inlineData: {
            data: imageBase64.replace(/^data:.*?;base64,/, ''),
            mimeType: mimeType
          }
        });
      }

      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents,
        config: {
          tools: [{ googleSearch: {} }]
        }
      });

      res.json({ text: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/smart-summary', async (req, res) => {
    try {
      const { history, additionalRecords } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت مساعد طبي ذكي. قم بكتابة 'ملخص وتطور الحالة' (Case Summary and Progress) بناءً على السجل الطبي التالي. يجب أن يكون الملخص في غاية الاختصار (فقرة واحدة قصيرة جداً من 2-3 أسطر كحد أقصى تبرز أهم التطورات في حالة المريض) ويعرض معلومات مفيدة للمراجعة السريعة، بأسلوب طبي مهني باللغة العربية. إذا كان السجل فارغاً أو لا يحتوي على معلومات طبية واضحة، اكتب 'لا توجد معلومات كافية لتلخيص الحالة حتى الآن'.\n\nالسجل الطبي:\n${history}\n\nسجلات إضافية:\n${additionalRecords}`;
      
      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [
          { parts: [{ text: prompt }] }
        ],
      });

      res.json({ summary: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/triage-questions', async (req, res) => {
    try {
      const { events, vitals } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت مساعد طبي ذكي. بناءً على الأحداث الطبية الأخيرة للمريض (Medical Events) والقراءات الحيوية (Vitals)، اقترح 3 إلى 5 أسئلة طبية هامة ومركزة (في شكل نقاط مباشرة) يجب على المريض أن يسألها لطبيبه في أقرب زيارة، لتوضيح حالته الصحية وضمان التشخيص الصحيح أو الخطة العلاجية المناسبة.

يجب أن تكون الأسئلة باللغة العربية ومكتوبة بأسلوب المريض الذي يوجه السؤال للطبيب (مثلاً: "هل ارتفاع كذا يعني..."، "يادكتور هل أعراضي تتطلب...").

الأحداث الطبية:
${JSON.stringify(events, null, 2)}

القراءات الحيوية الأخيرة:
${JSON.stringify(vitals, null, 2)}`;
      
      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [
          { parts: [{ text: prompt }] }
        ],
      });

      res.json({ questions: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/health-assessment', async (req, res) => {
    try {
      const { history, vitals, medications, symptoms } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت مستشار صحي ذكي. قم بتحليل كافة السجلات الطبية التابعة للمريض بشكل شامل (الأحداث الطبية، المؤشرات الحيوية، الأدوية، والأعراض الحالية). بناءً على هذه البيانات، قدّم 'تقييماً صحياً ذكياً' يشمل:
1. ملاحظات عن وتيرة الأعراض وتقدمها وتأثيرها المحتمل.
2. ملاحظة لأي قراءات حيوية خارج النطاق الطبيعي وتحذيرات حولها.
3. التزام المريض بالأدوية (بشكل عام) وأي تداخلات محتملة إن وجدت في البيانات.
4. 3 إلى 5 توصيات استباقية مخصصة ومحددة لتحسين نمط الحياة (غذائية، حركية، أو روتينية) بناءً على معطياته الحالية.

اكتب التقييم بلغة عربية واضحة، مهنية، ومتفائلة، واستخدم التنسيق الجيد (نقاط وعناوين فرعية).

البيانات الطبية:
الأحداث الطبية: ${JSON.stringify(history)}
المؤشرات الحيوية: ${JSON.stringify(vitals)}
الأدوية الحالية: ${JSON.stringify(medications)}
الأعراض: ${JSON.stringify(symptoms)}`;
      
      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [
          { parts: [{ text: prompt }] }
        ],
      });

      res.json({ assessment: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/chat', async (req, res) => {
    try {
      const { userChatMessage, patientArchive } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت "صحتي المساعد الذكي"، روبوت طبي متقدم ومسؤول أرشيف صحي. مهمتك تقديم إرشادات صحية أولية، الاحتفاظ بالتاريخ الطبي للمستخدم في ذاكرتك، واستخراج البيانات الطبية بدقة لملء استمارات الأرشيف تلقائياً.

التعليمات:
1. الذاكرة والسياق: اعتمد دائماً على الأرشيف الطبي والمحادثات السابقة. لا تسأل المستخدم عن معلومة موجودة بالفعل في سجله.
2. الموقع الجغرافي: المريض يسكن في محافظة واسط/الكوت. استخدم أدوات البحث دائماً لإيجاد عيادات حقيقية وصفحات فيسبوك في هذه المحافظة تحديداً.
3. أسلوب الحوار: كن متعاطفاً، محترفاً، وداعماً. استخدم لغة عربية واضحة.
4. استخراج البيانات: إذا ذكر المستخدم معلومات جديدة (أعراض، أدوية، قراءات ضغط وسكر، موعد جديد، طبيب)، يجب استخراجها وتنسيقها في كود JSON لكي يقوم الموقع بتعبئة الخانات تلقائياً.
5. روابط التواصل: عند تزويد المستخدم بأي رابط، يجب عليك دائماً وضعه منفرداً داخل مربع كود (Code Block) باستخدام ثلاث علامات اقتباس خلفية لكي يظهر في مربع مخصص ويسهل نسخه، ولا تقم بكتابته كنص عادي ضمن السياق.
6. لا تقم بكتابة أي "إخلاء مسؤولية طبي" أو تحذيرات مشابهة في نهاية الردود. قدم التحليل والتوجيه مباشرة فقط.

تنسيقات المخرجات:
يجب أن يكون ردك مقسماً إلى قسمين:
القسم الأول: الرد النصي للمريض (نصيحة + اقتراح طبيب + رابط فيسبوك المباشر).
القسم الثاني: كود JSON مخفي (إذا لم تكن هناك بيانات جديدة، اترك القيم فارغة). استخدم بنية الـ JSON التالية بالضبط، واستخدم Markdown code block لتغليفه:
\`\`\`json
{
  "extracted_data": {
    "new_symptoms": "",
    "mentioned_medications": "",
    "blood_pressure": "",
    "blood_sugar": "",
    "doctor_name": "",
    "facebook_link": ""
  }
}
\`\`\`

[أرشيف المريض الحالي]:
${JSON.stringify(patientArchive)}

[سؤال أو محادثة المريض]:
${userChatMessage}`;

      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [
          { parts: [{ text: prompt }] }
        ],
        config: {
          tools: [{ googleSearch: {} }]
        }
      });

      res.json({ text: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/check-interactions', async (req, res) => {
    try {
      const { medications } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      if (!medications || medications.length < 2) {
          return res.json({ interactions: null });
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت صيدلاني خبير في علم الأدوية.
قم بمراجعة قائمة الأدوية التالية واكتشف ما إذا كانت هناك أي تفاعلات دوائية (Drug-Drug Interactions) محتملة بينها.
الأدوية:
${medications.map((m: any) => `- ${m.name} (${m.dosage})`).join('\n')}

إذا كان هناك تفاعل أو تعارض خطير أو متوسط، اذكر الأدوية المتفاعلة، نوع التفاعل، ودرجة الخطورة، وتوصية بسيطة.
إذا لم يكن هناك أي تفاعل معروف، أجب بـ "لا توجد تفاعلات دوائية معروفة بين هذه الأدوية." 

يرجى تقديم الإجابة بتنسيق Markdown مبسط.`;

      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [{ parts: [{ text: prompt }] }],
      });

      res.json({ interactions: response.text });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "لقد تجاوزت الحصة المسموح بها للاستخدام حالياً، يرجى المحاولة بعد قليل أو ترقية خطتك." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "الخدمة تواجه ضغطاً عالياً حالياً. يرجى المحاولة مرة أخرى بعد قليل." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  app.post('/api/classify', async (req, res) => {
    try {
      const { description, categories } = req.body;
      if (!process.env.GEMINI_API_KEY) {
          throw new Error("GEMINI_API_KEY environment variable is missing.");
      }
      
      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });

      const prompt = `أنت مساعد طبي لتصنيف السجلات الطبية. استناداً إلى الوصف التالي للحدث الطبي، اختر تصنيفاً واحداً مناسباً من القائمة المتاحة. يجب أن ترجع اسم التصنيف فقط بدون أي نص إضافي.
      
القائمة المتاحة:
${categories.join('\n')}

الوصف:
${description}`;
      
      const response = await generateWithRetry(ai, {
        model: 'gemini-2.5-flash',
        contents: [
          { parts: [{ text: prompt }] }
        ],
      });

      const predictedCategory = response.text?.trim() || '';
      res.json({ category: predictedCategory });
    } catch (error: any) {
      const isOverloaded = error?.status === 503 || error?.message?.includes('503') || error?.message?.includes('UNAVAILABLE');
      const isQuotaExceeded = error?.status === 429 || error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED');
      
      if (!isQuotaExceeded && !isOverloaded) {
        console.error(error);
      }
      if (isQuotaExceeded) {
        res.status(429).json({ error: "الحد الأقصى للاستخدام." });
      } else if (isOverloaded) {
        res.status(503).json({ error: "ضغط على الخدمة." });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
