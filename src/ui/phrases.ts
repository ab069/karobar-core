/** Readable English for the short codes the server uses. */
export const english: Record<string, string> = {
  "cash": "Cash", "card": "Card", "wallet": "Mobile wallet", "owner": "Owner", "manager": "Manager", "cashier": "Cashier",
  "login": "Signed in", "login.failed": "Wrong PIN or staff code", "staff.create": "Added staff", "staff.update": "Changed staff",
  "settings.update": "Changed settings", "item.create": "Added an item", "item.update": "Changed an item",
  "stock.receive": "Received stock", "stock.count": "Counted stock", "sale.discount": "Gave a discount", "sale.refund": "Refunded a sale",
  "changed": "Changed", "shift.open": "Opened the drawer", "shift.close": "Closed the drawer", "cash.in": "Added cash", "cash.out": "Took out cash",
};

/** Urdu for every phrase the core shows. The English text is the key; a test fails if one is missing. */
export const urdu: Record<string, string> = {
  "Staff code": "اسٹاف کوڈ", "PIN": "پن", "Sign in": "سائن ان", "Sign out": "سائن آؤٹ",
  "Loading": "لوڈ ہو رہا ہے", "Try again": "دوبارہ کوشش کریں", "Cancel": "منسوخ", "Close": "بند کریں", "Save": "محفوظ کریں",
  "Print receipt": "رسید پرنٹ کریں", "Saved": "محفوظ ہو گیا", "Pages": "صفحات",
  "This screen stopped working. Nothing you saved is lost.": "یہ اسکرین رک گئی ہے۔ آپ کا محفوظ کیا ہوا ڈیٹا موجود ہے۔",
  "Reload": "دوبارہ لوڈ کریں",

  "Can't reach the shop server. Check the network and try again.": "دکان کے سرور سے رابطہ نہیں ہو رہا۔ نیٹ ورک دیکھ کر دوبارہ کوشش کریں۔",
  "Staff code or PIN is wrong": "اسٹاف کوڈ یا پن غلط ہے",
  "Too many wrong attempts. Try again in 15 minutes.": "بہت زیادہ غلط کوششیں ہوئیں۔ 15 منٹ بعد کوشش کریں۔",
  "Your role does not allow this": "آپ کو اس کی اجازت نہیں ہے",
  "Open your cash drawer first": "پہلے اپنا کیش دراز کھولیں",
  "Prices changed. Check the new total and try again.": "قیمتیں بدل گئی ہیں۔ نیا ٹوٹل دیکھ کر دوبارہ کوشش کریں۔",
  "A discount this large needs a manager": "اتنی رعایت کے لیے مینیجر کی ضرورت ہے",
  "An item in this sale is no longer sold": "اس بل کی ایک چیز اب فروخت نہیں ہوتی",
  "That code or barcode is already in use": "یہ کوڈ یا بارکوڈ پہلے سے استعمال میں ہے",
  "The shop needs at least one active owner": "دکان میں کم از کم ایک فعال مالک ہونا ضروری ہے",
  "The count matches the stock already recorded": "گنتی درج شدہ اسٹاک کے برابر ہے",
  "Something went wrong on the server. Nothing was saved.": "سرور پر خرابی ہوئی۔ کچھ محفوظ نہیں ہوا۔",

  "Drawer": "کیش دراز", "Your drawer is closed": "آپ کا دراز بند ہے",
  "Count the cash you are starting with, then open the drawer to begin selling.": "شروع کی نقد رقم گنیں، پھر فروخت کے لیے دراز کھولیں۔",
  "Starting cash": "ابتدائی نقد", "Open drawer": "دراز کھولیں", "Opened at": "کھلنے کا وقت",
  "Cash from sales": "فروخت سے نقد", "Cash added or taken out": "ڈالی یا نکالی گئی نقد", "Should be in the drawer": "دراز میں ہونا چاہیے",
  "Add or take out cash": "نقد ڈالیں یا نکالیں", "Take out": "نکالیں", "Add": "ڈالیں", "Amount": "رقم", "Reason": "وجہ",
  "Close drawer": "دراز بند کریں", "Cash counted": "گنی ہوئی نقد", "Drawer closed": "دراز بند ہو گیا",
  "The drawer matches.": "دراز کا حساب برابر ہے۔", "{amount} more than expected": "توقع سے {amount} زیادہ", "{amount} less than expected": "توقع سے {amount} کم",
  "Count the cash before you look at the expected amount.": "متوقع رقم دیکھنے سے پہلے نقد گنیں۔",

  "Sales": "فروخت", "From": "سے", "To": "تک", "Receipt": "رسید", "Time": "وقت", "Staff": "اسٹاف", "Total": "ٹوٹل",
  "No sales on these days.": "ان دنوں میں کوئی فروخت نہیں۔", "Refund": "واپسی", "Refund items": "چیزیں واپس کریں",
  "Quantity to return": "واپسی کی مقدار", "{n} left to return": "{n} واپس ہو سکتی ہیں", "Pay back by": "رقم واپسی کا طریقہ",
  "Refund {amount}": "{amount} واپس کریں", "Refunded": "رقم واپس ہو گئی", "Enter a quantity to return.": "واپسی کی مقدار لکھیں۔",
  "cash": "نقد", "card": "کارڈ", "wallet": "موبائل والٹ",

  "Enter an amount like 1250 or 1250.50": "رقم اس طرح لکھیں: 1250 یا 1250.50",

  "Subtotal": "ذیلی ٹوٹل", "Discount": "رعایت", "Tax": "ٹیکس", "Tax included": "ٹیکس شامل", "Paid": "ادا شدہ", "Change": "بقایا",
  "Tax no.": "ٹیکس نمبر", "Served by {name}": "کیشیئر: {name}", "Refund for an earlier sale": "پچھلی فروخت کی واپسی",

  "Reports": "رپورٹس", "Net sales": "خالص فروخت", "Profit before expenses": "اخراجات سے پہلے منافع",
  "Sales: {sales}. Refunds: {refunds}.": "فروخت: {sales}۔ واپسی: {refunds}۔", "Discounts given": "دی گئی رعایت", "Tax collected": "وصول شدہ ٹیکس",
  "How people paid": "ادائیگی کے طریقے", "Best sellers": "سب سے زیادہ فروخت", "Each day": "روزانہ", "Item": "چیز", "Quantity": "مقدار",

  "Add staff": "اسٹاف شامل کریں", "Edit staff": "اسٹاف میں تبدیلی", "Name": "نام", "Role": "عہدہ", "owner": "مالک", "manager": "مینیجر", "cashier": "کیشیئر",
  "New PIN": "نیا پن", "Leave empty to keep the current PIN.": "موجودہ پن رکھنے کے لیے خالی چھوڑیں۔", "At least 6 characters.": "کم از کم 6 حروف یا ہندسے۔",
  "Can sign in": "سائن ان کر سکتا ہے", "Switched off": "بند", "Edit": "تبدیل کریں",

  "Settings": "ترتیبات", "Shop name": "دکان کا نام", "Address": "پتہ", "Phone": "فون", "Tax number": "ٹیکس نمبر", "Message under the receipt": "رسید کے نیچے پیغام",
  "Currency code": "کرنسی کوڈ", "Time zone": "ٹائم زون", "Prices already include tax": "قیمتوں میں ٹیکس شامل ہے",

  "Stock change": "اسٹاک میں فرق", "Difference": "فرق", "Active": "فعال", "Barcode": "بارکوڈ", "Tax %": "ٹیکس %", "Yes": "ہاں", "No": "نہیں",
  "Price": "قیمت", "Cost": "لاگت", "In stock": "اسٹاک میں", "changed": "تبدیل ہوا",
  "Everything": "سب کچھ", "Nothing recorded on these days.": "ان دنوں میں کچھ درج نہیں۔", "Show older": "پرانے دکھائیں", "Back to newest": "تازہ ترین پر واپس",
  "Other open drawers": "دوسرے کھلے دراز", "Close {name}'s drawer": "{name} کا دراز بند کریں", "This cash drawer is not open": "یہ کیش دراز کھلا نہیں ہے",
  "Your cash drawer is already open": "آپ کا کیش دراز پہلے سے کھلا ہے",
  "An earlier try was already saved. Check it before you save this one.": "پچھلی کوشش محفوظ ہو چکی ہے۔ دوبارہ محفوظ کرنے سے پہلے اسے دیکھ لیں۔",
  "Activity": "سرگرمی", "Action": "عمل", "Details": "تفصیل",
  "login": "سائن ان", "login.failed": "ناکام سائن ان", "staff.create": "اسٹاف شامل کیا", "staff.update": "اسٹاف میں تبدیلی",
  "settings.update": "ترتیبات بدلیں", "item.create": "چیز شامل کی", "item.update": "چیز میں تبدیلی", "stock.receive": "مال وصول کیا",
  "stock.count": "اسٹاک گنا", "sale.discount": "رعایت دی", "sale.refund": "رقم واپس کی", "shift.open": "دراز کھولا",
  "shift.close": "دراز بند کیا", "cash.in": "نقد ڈالی", "cash.out": "نقد نکالی",
};
