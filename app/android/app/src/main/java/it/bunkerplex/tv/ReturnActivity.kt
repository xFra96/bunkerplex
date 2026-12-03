package it.bunkerplex.tv

import android.app.Activity
import android.os.Bundle

/** «Torna all'app» dalla pagina finale di Google nel browser (bunkerplex://torna).
 *  Chrome apre dai link solo attivita' BROWSABLE: questa riporta davanti l'app gia' aperta,
 *  dove l'accesso e' gia' fatto, e si chiude senza farsi vedere. */
class ReturnActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }
        finish()
    }
}
